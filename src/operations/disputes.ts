import { createHash, randomUUID } from 'node:crypto';
import { and, count, desc, eq, lt, ne, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { evidenceLimit, evidenceMaxFiles } from '../../contracts/reports-v1';
import { checkerPublications } from '../schema';
import { evidenceRedactions, reportEvidence, reportOutbox, reports } from '../reports/schema';
import type { ReportStorage } from '../reports/storage';
import { ReportError } from '../reports/service';
import { audit, notify, type OperationsDb, type OperationsTx, type StaffActor } from './reviews';
import { disputes, disputeResponses } from './schema';

export type Claimant = { id: string; publication?: string };

export function createDisputes(pool: Pool, storage: ReportStorage) {
  const db = drizzle(pool);
  async function find(query: OperationsDb | OperationsTx, id: string, lock = false) {
    const select = query.select({ item: disputes, report: reports, publication: checkerPublications })
      .from(disputes).innerJoin(reports, eq(reports.id, disputes.reportId))
      .innerJoin(checkerPublications, eq(checkerPublications.id, disputes.publicationId))
      .where(eq(disputes.publicId, id)).limit(1);
    const [row] = lock ? await select.for('update') : await select;
    if (!row) throw new ReportError(404, 'DISPUTE_NOT_FOUND');
    return row;
  }
  function party(row: Awaited<ReturnType<typeof find>>, actor: Claimant) {
    if (row.item.claimant === actor.id && (!actor.publication || actor.publication === row.publication.publicId)) return 'CLAIMANT';
    if (!actor.publication && row.report.ownerId === actor.id) return 'REPORTER';
    throw new ReportError(404, 'DISPUTE_NOT_FOUND');
  }

  return {
    async create(actor: Claimant, publicId: string, relationship: string, reason: string) {
      if (actor.publication && actor.publication !== publicId) throw new ReportError(404, 'PUBLICATION_NOT_FOUND');
      return db.transaction(async tx => {
        const [row] = await tx.select({ pub: checkerPublications, owner: reports.ownerId }).from(checkerPublications)
          .innerJoin(reports, eq(reports.id, checkerPublications.reportId)).where(eq(checkerPublications.publicId, publicId)).for('update');
        if (!row || row.owner === actor.id || row.pub.state === 'DRAFT' || row.pub.state === 'PENDING') {
          throw new ReportError(404, 'PUBLICATION_NOT_FOUND');
        }
        const [previous] = await tx.select().from(disputes).where(and(eq(disputes.publicationId, row.pub.id),
          eq(disputes.claimant, actor.id), ne(disputes.state, 'RESOLVED')));
        if (previous) return { id: previous.publicId, state: previous.state };
        if (row.pub.state === 'WITHDRAWN') throw new ReportError(404, 'PUBLICATION_NOT_FOUND');
        const [item] = await tx.insert(disputes).values({ reportId: row.pub.reportId!, publicationId: row.pub.id, claimant: actor.id, relationship, reason }).returning();
        await tx.update(checkerPublications).set({ disputed: true }).where(eq(checkerPublications.id, row.pub.id));
        return { id: item.publicId, state: item.state };
      });
    },
    async list(actor: Claimant) {
      const rows = await db.select({ id: disputes.publicId, state: disputes.state, createdAt: disputes.createdAt })
        .from(disputes).innerJoin(checkerPublications, eq(checkerPublications.id, disputes.publicationId))
        .where(and(eq(disputes.claimant, actor.id), actor.publication ? eq(checkerPublications.publicId, actor.publication) : undefined))
        .orderBy(desc(disputes.id)).limit(30);
      return rows;
    },
    async read(actor: Claimant, id: string) {
      const row = await find(db, id);
      const role = party(row, actor);
      const responses = await db.select({ content: disputeResponses.content, createdAt: disputeResponses.createdAt }).from(disputeResponses)
        .where(and(eq(disputeResponses.disputeId, row.item.id), eq(disputeResponses.party, role))).orderBy(desc(disputeResponses.createdAt)).limit(30);
      return { id, version: row.item.version, state: row.item.state, role, responses,
        deadline: role === 'REPORTER' ? row.item.reporterDeadline : null,
        summary: role === 'REPORTER' ? row.item.reporterSummary : row.item.claimantSummary,
        sharedCopy: Boolean(role === 'REPORTER' ? row.item.reporterCopy : row.item.claimantCopy),
        evidence: await db.select({ id: reportEvidence.publicId, status: reportEvidence.state, mime: reportEvidence.mime })
          .from(reportEvidence).where(and(eq(reportEvidence.disputeId, row.item.id), eq(reportEvidence.disputeParty, role))),
      };
    },
    async respond(actor: Claimant, id: string, expectedVersion: number, content: string) {
      return db.transaction(async tx => {
        const row = await find(tx, id, true);
        const role = party(row, actor);
        if (row.item.version !== expectedVersion || row.item.state === 'RESOLVED') throw new ReportError(409, 'VERSION_CONFLICT');
        if (role === 'REPORTER' && !row.item.reporterDeadline) throw new ReportError(403, 'RESPONSE_NOT_REQUESTED');
        await tx.insert(disputeResponses).values({ disputeId: row.item.id, party: role, content });
        await tx.update(disputes).set({ version: expectedVersion + 1 }).where(eq(disputes.id, row.item.id));
        return { id, version: expectedVersion + 1 };
      });
    },
    async intent(actor: Claimant, id: string, mime: string, size: number) {
      if (size > evidenceLimit(mime)) throw new ReportError(422, 'EVIDENCE_SIZE_INVALID');
      return db.transaction(async tx => {
        const row = await find(tx, id, true);
        const role = party(row, actor);
        if (row.item.state === 'RESOLVED' || (role === 'REPORTER' && !row.item.reporterDeadline)) throw new ReportError(403, 'RESPONSE_NOT_REQUESTED');
        const [usage] = await tx.select({ total: count() }).from(reportEvidence).where(and(eq(reportEvidence.disputeId, row.item.id),
          eq(reportEvidence.disputeParty, role), sql`(${reportEvidence.state} in ('QUEUED','CLEAN') or
            (${reportEvidence.state}='AWAITING_UPLOAD' and ${reportEvidence.expiresAt}>now()))`));
        if (usage.total >= evidenceMaxFiles) throw new ReportError(422, 'EVIDENCE_LIMIT');
        const [item] = await tx.insert(reportEvidence).values({ reportId: row.report.id, disputeId: row.item.id, disputeParty: role,
          mime, size, quarantineKey: storage.prefix + 'quarantine/' + randomUUID(), expiresAt: new Date(Date.now() + 300000) }).returning();
        return { id: item.publicId, expiresAt: item.expiresAt };
      });
    },
    async upload(actor: Claimant, id: string, evidenceId: string, mime: string, bytes: Buffer, requestId?: string) {
      const row = await find(db, id);
      const role = party(row, actor);
      const [item] = await db.select().from(reportEvidence).where(and(eq(reportEvidence.publicId, evidenceId),
        eq(reportEvidence.disputeId, row.item.id), eq(reportEvidence.disputeParty, role)));
      if (!item || row.item.state === 'RESOLVED') throw new ReportError(404, 'EVIDENCE_NOT_FOUND');
      if (item.state === 'QUEUED' || item.state === 'CLEAN') return { id: evidenceId, status: item.state };
      if (item.state !== 'AWAITING_UPLOAD' || item.expiresAt <= new Date()) throw new ReportError(409, 'EVIDENCE_EXPIRED');
      if (mime !== item.mime || bytes.length !== item.size) throw new ReportError(422, 'EVIDENCE_MISMATCH');
      await storage.upload(item.quarantineKey, mime, bytes);
      return db.transaction(async tx => {
        const current = await find(tx, id, true);
        if (current.item.state === 'RESOLVED') throw new ReportError(409, 'DISPUTE_CLOSED');
        const [ready] = await tx.update(reportEvidence).set({ receivedAt: new Date(), state: 'QUEUED', sha256: createHash('sha256').update(bytes).digest('hex') })
          .where(and(eq(reportEvidence.id, item.id), eq(reportEvidence.state, 'AWAITING_UPLOAD'), sql`${reportEvidence.expiresAt}>now()`)).returning();
        if (ready) await tx.insert(reportOutbox).values({ topic: 'EVIDENCE_SCAN', resourceId: ready.id, version: 1, requestId });
        return { id: evidenceId, status: ready?.state ?? 'QUEUED' };
      });
    },
    async copy(actor: Claimant, id: string) {
      const row = await find(db, id);
      const role = party(row, actor);
      const reference = role === 'REPORTER' ? row.item.reporterCopy : row.item.claimantCopy;
      if (!reference) throw new ReportError(404, 'EVIDENCE_NOT_FOUND');
      const [copy] = await db.select({ key: evidenceRedactions.objectKey }).from(evidenceRedactions)
        .where(and(eq(evidenceRedactions.id, reference), eq(evidenceRedactions.state, 'READY')));
      if (!copy?.key) throw new ReportError(404, 'EVIDENCE_NOT_FOUND');
      return { url: await storage.access(copy.key), expiresIn: 60 };
    },
    async queue(staff: StaffActor, state: string, cursor?: string) {
      const rows = await db.select({ id: disputes.publicId, state: disputes.state, version: disputes.version,
        createdAt: disputes.createdAt, rowId: disputes.id })
        .from(disputes).innerJoin(reports, eq(disputes.reportId, reports.id))
        .where(and(eq(disputes.state, state), ne(disputes.claimant, staff.id), ne(reports.ownerId, staff.id),
          cursor ? lt(disputes.id, cursor) : undefined)).orderBy(desc(disputes.id)).limit(31);
      return { items: rows.slice(0, 30).map(({ id, state, version, createdAt }) => ({ id, state, version, createdAt })),
        nextCursor: rows.length > 30 ? rows[29].rowId : null };
    },
    async detail(staff: StaffActor, id: string) {
      const { item, report, publication } = await find(db, id);
      if (item.claimant === staff.id || report.ownerId === staff.id) throw new ReportError(404, 'DISPUTE_NOT_FOUND');
      const responses = await db.select({ party: disputeResponses.party, content: disputeResponses.content,
        createdAt: disputeResponses.createdAt }).from(disputeResponses).where(eq(disputeResponses.disputeId, item.id))
        .orderBy(desc(disputeResponses.createdAt)).limit(30);
      const evidence = await db.select({ id: reportEvidence.publicId, status: reportEvidence.state, mime: reportEvidence.mime,
        party: reportEvidence.disputeParty, redaction: evidenceRedactions.publicId, redactionState: evidenceRedactions.state }).from(reportEvidence)
        .leftJoin(evidenceRedactions, eq(evidenceRedactions.evidenceId, reportEvidence.id)).where(eq(reportEvidence.disputeId, item.id));
      return { id, reportId: report.publicId, relationship: item.relationship, reason: item.reason, state: item.state, version: item.version,
        deadline: item.reporterDeadline, publication: publication.state, responses, evidence };
    },
    async decide(staff: StaffActor, id: string, input: {
      expectedVersion: number; decision: 'REQUEST_REPORTER' | 'REQUEST_CLAIMANT' | 'RESTRICT' | 'RESTORE' | 'DISMISS' | 'UPHOLD_OWNERSHIP';
      reason: string; claimantSummary: string; reporterSummary: string;
      ownershipEvidence?: string; sharedCopy?: string | null;
    }) {
      return db.transaction(async tx => {
        const row = await find(tx, id, true);
        if (row.item.claimant === staff.id || row.report.ownerId === staff.id) throw new ReportError(404, 'DISPUTE_NOT_FOUND');
        if (row.item.version !== input.expectedVersion || row.item.state === 'RESOLVED') throw new ReportError(409, 'VERSION_CONFLICT');
        const { decision, reason, claimantSummary, reporterSummary } = input;
        let state = row.item.state;
        let deadline = row.item.reporterDeadline;
        if (decision === 'REQUEST_REPORTER') {
          state = 'AWAITING_REPORTER';
          deadline = new Date(Date.now() + 7 * 86_400_000);
        }
        if (decision === 'REQUEST_CLAIMANT') state = 'AWAITING_CLAIMANT';
        if (decision === 'DISMISS') state = 'RESOLVED';
        if (decision === 'UPHOLD_OWNERSHIP') {
          const [proof] = input.ownershipEvidence ? await tx.select({ id: reportEvidence.id }).from(reportEvidence).where(and(
            eq(reportEvidence.publicId, input.ownershipEvidence), eq(reportEvidence.disputeId, row.item.id),
            eq(reportEvidence.disputeParty, 'CLAIMANT'), eq(reportEvidence.state, 'CLEAN'))) : [];
          if (!proof) throw new ReportError(422, 'OWNERSHIP_EVIDENCE_REQUIRED');
          if (row.publication.state !== 'WITHDRAWN') await tx.update(checkerPublications).set({ state: 'RESTRICTED' })
            .where(eq(checkerPublications.id, row.publication.id));
          state = 'RESOLVED';
        }
        let sharing: Partial<typeof disputes.$inferInsert> = {};
        if (input.sharedCopy !== undefined) {
          if (decision !== 'REQUEST_REPORTER' && decision !== 'REQUEST_CLAIMANT') throw new ReportError(422, 'INVALID_REQUEST');
          const [redacted] = input.sharedCopy ? await tx.select({ id: evidenceRedactions.id }).from(evidenceRedactions)
            .innerJoin(reportEvidence, eq(reportEvidence.id, evidenceRedactions.evidenceId)).where(and(
              eq(evidenceRedactions.publicId, input.sharedCopy), eq(evidenceRedactions.state, 'READY'),
              eq(reportEvidence.disputeId, row.item.id), eq(reportEvidence.disputeParty, decision === 'REQUEST_REPORTER' ? 'CLAIMANT' : 'REPORTER'))) : [];
          if (input.sharedCopy && !redacted) throw new ReportError(422, 'CHECKLIST_REDACTION_INVALID');
          sharing = decision === 'REQUEST_REPORTER' ? { reporterCopy: redacted?.id ?? null } : { claimantCopy: redacted?.id ?? null };
        }
        if (decision === 'RESTRICT' || decision === 'RESTORE') {
          const required = decision === 'RESTRICT' ? 'APPROVED' : 'RESTRICTED';
          if (row.publication.state !== required || row.report.state === 'RETRACTED'
            || !row.publication.reviewedAt || !row.publication.summary) throw new ReportError(409, 'PUBLICATION_NOT_ELIGIBLE');
          await tx.update(checkerPublications).set({ state: decision === 'RESTRICT' ? 'RESTRICTED' : 'APPROVED' })
            .where(eq(checkerPublications.id, row.publication.id));
        }
        const version = row.item.version + 1;
        await tx.update(disputes).set({ state, claimantSummary, reporterSummary, version, reporterDeadline: deadline, ...sharing }).where(eq(disputes.id, row.item.id));
        if (state === 'RESOLVED') {
          await tx.update(checkerPublications).set({ disputed: sql`exists (select 1 from public.disputes
            where publication_id=${row.publication.id} and state<>'RESOLVED')` }).where(eq(checkerPublications.id, row.publication.id));
        }
        await audit(tx, staff, 'DISPUTE_' + decision, id, reason, { version });
        await notify(tx, row.report.ownerId, decision === 'REQUEST_REPORTER' ? 'REPORT_RESPONSE_REQUESTED' : 'DISPUTE_UPDATED',
          id, 'dispute:reporter:' + id + ':' + version, deadline ?? undefined);
        await notify(tx, row.item.claimant, 'DISPUTE_UPDATED', id, 'dispute:claimant:' + id + ':' + version);
        return { id, state, version, deadline };
      });
    },
  };
}
