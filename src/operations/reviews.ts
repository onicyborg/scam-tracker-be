import { and, desc, eq, inArray, isNull, lt, ne } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { v7 } from 'uuid';
import type { ReviewDecision } from '../../contracts/operations-v1';
import type { NoticeKind } from '../../contracts/operations-v1';
import { checkerIdentifiers, checkerPublications } from '../schema';
import { evidenceRedactions, reportEvidence, reportEvents, reports } from '../reports/schema';
import { ReportError } from '../reports/service';
import { disputes, memberNotices, operationsAudit, reportReviews } from './schema';
import { forumPosts, forumRevisions } from '../community/schema';
import { registerApprovedIncident } from '../maps/service';

export type OperationsDb = ReturnType<typeof drizzle>;
export type OperationsTx = Parameters<Parameters<OperationsDb['transaction']>[0]>[0];
export type StaffActor = { id: string; role: string; requestId: string };

export async function audit(tx: OperationsTx, staff: StaffActor, action: string, subject: string, reason: string, details: Record<string, unknown> = {}) {
  await tx.insert(operationsAudit).values({ actorId: staff.id, requestId: staff.requestId, action, subject, reason, details });
}

export async function notify(tx: OperationsTx, ownerId: string, kind: NoticeKind, resource: string, dedupe: string, deadline?: Date) {
  await tx.insert(memberNotices).values({ ownerId, kind, resource, dedupe, deadline }).onConflictDoNothing();
}

type Review = {
  decision: ReviewDecision; expectedVersion: number; reason: string;
  checklist?: { targetEvidence: string[]; fraudEvidence: string[]; redactions: string[]; redactionChecked: boolean;
    sourceGroup: string; sourceRationale: string; officialReference?: string; officialScope?: 'PAYMENT_IDENTIFIER' | 'REPORTED_INCIDENT' };
};

const reviewStates = ['PENDING_REVIEW', 'NEEDS_EVIDENCE', 'APPROVED', 'REJECTED'] as const;
const publicSummary = 'Laporan dugaan penipuan telah ditinjau. Peninjau memeriksa bukti yang mengaitkan tujuan pembayaran dengan kejadian dan mendukung dugaan tersebut.';
const officialSummaries = {
  PAYMENT_IDENTIFIER: 'Peninjau mencatat konfirmasi resmi yang mencakup tujuan pembayaran ini.',
  REPORTED_INCIDENT: 'Peninjau mencatat konfirmasi resmi yang mencakup kejadian dalam laporan ini.',
};

function view(row: typeof reports.$inferSelect) {
  return { id: row.publicId, caseId: row.caseId, state: row.state, version: row.version, fields: row.fields,
    updatedAt: row.updatedAt.toISOString(), expiresAt: null };
}

export function createReviews(pool: Pool) {
  const db = drizzle(pool);

  async function find(query: OperationsDb | OperationsTx, staff: StaffActor, id: string, lock = false) {
    const select = query.select().from(reports)
      .where(and(eq(reports.publicId, id), ne(reports.ownerId, staff.id), inArray(reports.state, reviewStates))).limit(1);
    const [report] = lock ? await select.for('update') : await select;
    if (!report) throw new ReportError(404, 'REPORT_NOT_FOUND');
    const [conflict] = await query.select({ id: disputes.id }).from(disputes)
      .where(and(eq(disputes.reportId, report.id), eq(disputes.claimant, staff.id))).limit(1);
    if (conflict) throw new ReportError(404, 'REPORT_NOT_FOUND');
    return report;
  }

  return {
    async publicRedactions(id: string) {
      const [publication] = await db.select({ reportId: checkerPublications.reportId, checklist: reportReviews.checklist }).from(checkerPublications)
        .innerJoin(reportReviews, eq(reportReviews.id, checkerPublications.approvalReviewId))
        .where(and(eq(checkerPublications.publicId, id), eq(checkerPublications.state, 'APPROVED')));
      if (!publication?.reportId) throw new ReportError(404, 'PUBLICATION_NOT_FOUND');
      const approved = publication.checklist?.redactions;
      if (!Array.isArray(approved)) return [];
      return db.select({ id: evidenceRedactions.publicId, key: evidenceRedactions.objectKey }).from(evidenceRedactions)
        .innerJoin(reportEvidence, eq(reportEvidence.id, evidenceRedactions.evidenceId))
        .where(and(eq(reportEvidence.reportId, publication.reportId), isNull(reportEvidence.disputeId),
          eq(evidenceRedactions.state, 'READY'), inArray(evidenceRedactions.publicId, approved)));
    },
    async queue(staff: StaffActor, state: typeof reviewStates[number], cursor?: string) {
      const rows = await db.select().from(reports).where(and(eq(reports.state, state), ne(reports.ownerId, staff.id),
        cursor ? lt(reports.id, cursor) : undefined)).orderBy(desc(reports.id)).limit(31);
      return { items: rows.slice(0, 30).map(view), nextCursor: rows.length > 30 ? rows[29].id : null };
    },
    async detail(staff: StaffActor, id: string) {
      const row = await find(db, staff, id);
      const [publication] = await db.select({ id: checkerPublications.publicId, state: checkerPublications.state, summary: checkerPublications.summary })
        .from(checkerPublications).where(eq(checkerPublications.reportId, row.id)).orderBy(desc(checkerPublications.id)).limit(1);
      const proofs = await db.select({ id: reportEvidence.publicId, mime: reportEvidence.mime, status: reportEvidence.state,
        redaction: evidenceRedactions.publicId, redactionState: evidenceRedactions.state })
        .from(reportEvidence).leftJoin(evidenceRedactions, eq(evidenceRedactions.evidenceId, reportEvidence.id))
        .where(and(eq(reportEvidence.reportId, row.id), isNull(reportEvidence.disputeId)));
      const byEvidence = new Map<string, { id: string; mime: string; status: string; redactions: { id: string; status: string }[] }>();
      for (const proof of proofs) {
        const item = byEvidence.get(proof.id) ?? { id: proof.id, mime: proof.mime, status: proof.status, redactions: [] };
        if (proof.redaction && proof.redactionState) item.redactions.push({ id: proof.redaction, status: proof.redactionState });
        byEvidence.set(proof.id, item);
      }
      const discussion = row.caseId ? await db.select({ id: forumPosts.id, alias: forumPosts.alias, body: forumRevisions.body,
        createdAt: forumPosts.createdAt }).from(forumPosts).innerJoin(forumRevisions,and(eq(forumRevisions.postId,forumPosts.id),
          eq(forumRevisions.version,forumPosts.publicVersion))).where(and(eq(forumPosts.threadId,row.caseId),isNull(forumPosts.hiddenAt)))
          .orderBy(desc(forumPosts.id)).limit(50) : [];
      return { ...view(row), discussion, publication, publicPreview: publicSummary, proofs: [...byEvidence.values()] };
    },
    async decide(staff: StaffActor, id: string, input: Review) {
      return db.transaction(async tx => {
        const report = await find(tx, staff, id, true);
        const { decision, checklist, reason } = input;
        if (report.version !== input.expectedVersion) throw new ReportError(409, 'VERSION_CONFLICT', { currentVersion: report.version });
        const now = new Date();
        const reviewId = v7();
        let state = report.state;
        if (decision === 'RESTRICT' || decision === 'RESTORE') {
          const [publication] = await tx.select().from(checkerPublications).where(and(eq(checkerPublications.reportId, report.id),
            eq(checkerPublications.state, decision === 'RESTRICT' ? 'APPROVED' : 'RESTRICTED')))
            .orderBy(desc(checkerPublications.id)).limit(1).for('update');
          if (!publication?.summary || !publication.reviewedAt) throw new ReportError(409, 'PUBLICATION_NOT_ELIGIBLE');
          await tx.update(checkerPublications).set({ state: decision === 'RESTRICT' ? 'RESTRICTED' : 'APPROVED' })
            .where(eq(checkerPublications.id, publication.id));
        } else {
          if (report.state !== 'PENDING_REVIEW') throw new ReportError(409, 'REPORT_LOCKED');
          if (decision === 'APPROVE') {
            if (!checklist?.redactionChecked) throw new ReportError(422, 'CHECKLIST_REQUIRED');
            if (!report.fields.target || !report.targetDigest) throw new ReportError(422, 'CHECKLIST_TARGET_MISSING');
            const [submission] = await tx.select({ details: reportEvents.details }).from(reportEvents)
              .where(and(eq(reportEvents.reportId, report.id), eq(reportEvents.action, 'SUBMITTED')))
              .orderBy(desc(reportEvents.version)).limit(1);
            const snapshot = Array.isArray(submission?.details.evidence) ? submission.details.evidence : [];
            const evidenceIds = [...new Set([...checklist.targetEvidence, ...checklist.fraudEvidence])];
            const evidence = await tx.select().from(reportEvidence).where(and(eq(reportEvidence.reportId, report.id),
              eq(reportEvidence.state, 'CLEAN'), inArray(reportEvidence.publicId, evidenceIds)));
            const eligible = new Set(evidence.filter(item => snapshot.includes(item.id)).map(item => item.publicId));
            const proofErrors: Record<string, string> = {};
            if (checklist.targetEvidence.some(id => !eligible.has(id))) {
              proofErrors['checklist.targetEvidence'] = 'Pilih bukti tujuan pembayaran yang lolos pemindaian dan tercatat pada versi laporan ini.';
            }
            if (checklist.fraudEvidence.some(id => !eligible.has(id))) {
              proofErrors['checklist.fraudEvidence'] = 'Pilih bukti dugaan penipuan yang lolos pemindaian dan tercatat pada versi laporan ini.';
            }
            if (Object.keys(proofErrors).length) {
              throw new ReportError(422, 'CHECKLIST_EVIDENCE_INVALID', { fieldErrors: proofErrors });
            }
            const photos = evidence.filter(item => item.mime !== 'application/pdf');
            const redacted = await tx.select().from(evidenceRedactions).where(and(eq(evidenceRedactions.state, 'READY'),
              inArray(evidenceRedactions.publicId, checklist.redactions), inArray(evidenceRedactions.evidenceId, photos.map(item => item.id))));
            const redactionErrors: Record<string, string> = {};
            for (const photo of photos) {
              if (!redacted.some(item => item.evidenceId === photo.id && item.objectKey)) {
                redactionErrors['checklist.redactions.' + photo.publicId] = 'Pilih satu salinan redaksi berstatus siap untuk gambar ini.';
              }
            }
            if (redacted.length !== checklist.redactions.length) {
              redactionErrors['checklist.redactions'] = 'Gunakan salinan redaksi hanya untuk gambar yang dipilih sebagai bukti.';
            }
            if (Object.keys(redactionErrors).length) throw new ReportError(422, 'CHECKLIST_REDACTION_INVALID', { fieldErrors: redactionErrors });

            const target = report.fields.target;
            const [identifier] = await tx.select().from(checkerIdentifiers).where(and(eq(checkerIdentifiers.type, target.type),
              eq(checkerIdentifiers.namespace, target.namespace), eq(checkerIdentifiers.keyVersion, 1), eq(checkerIdentifiers.digest, report.targetDigest)));
            if (!identifier || identifier.conflicted) throw new ReportError(409, 'PUBLICATION_NOT_ELIGIBLE');
            await tx.update(checkerPublications).set({ state: 'WITHDRAWN' }).where(and(eq(checkerPublications.reportId, report.id),
              inArray(checkerPublications.state, ['APPROVED', 'RESTRICTED'])));
            await tx.insert(checkerPublications).values({ reportId: report.id, identifierId: identifier.id, reviewedAt: now,
              state: 'APPROVED', summary: checklist.officialScope ? officialSummaries[checklist.officialScope] : publicSummary,
              sourceGroup: checklist.sourceGroup.toLowerCase(), approvalReviewId: reviewId,
              sourceProof: evidence.find(item => item.publicId === checklist.fraudEvidence[0])?.sha256,
              assessment: checklist.officialReference && checklist.officialScope ? 'OFFICIAL_CONFIRMATION' : 'REPORTED' });
            state = 'APPROVED';
          } else {
            state = decision === 'REJECT' ? 'REJECTED' : 'NEEDS_EVIDENCE';
          }
        }
        const version = report.version + 1;
        await tx.update(reports).set({ state, version, updatedAt: now }).where(eq(reports.id, report.id));
        await tx.insert(reportReviews).values({ id: reviewId, reportId: report.id, actorId: staff.id, reportVersion: report.version, decision, reason, checklist });
        if (decision === 'APPROVE') await registerApprovedIncident(tx, report.id, staff.id);
        await audit(tx, staff, 'REPORT_' + decision, report.publicId, reason, { version });
        await notify(tx, report.ownerId, 'REPORT_REVIEWED', report.publicId, 'review:' + report.id + ':' + version);
        await tx.insert(reportEvents).values({ reportId: report.id, actorId: staff.id, action: decision, version, details: { reason } });
        return { id, version, state };
      });
    },
  };
}
