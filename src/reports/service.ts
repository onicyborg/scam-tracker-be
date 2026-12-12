import { createHash, randomUUID } from 'node:crypto';
import { and, count, desc, eq, isNull, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import type { z } from 'zod';
import { agreement, categories, evidenceLimit, evidenceMaxFiles, type RedactionRectangle, type ReportFields, type ReportView } from '../../contracts/reports-v1';
import { checkerIdentifiers, checkerPublications } from '../schema';
import { initialQuota, type QuotaPolicy } from '../../contracts/operations-v1';
import { disputes, operationsAudit, quotaPolicies, reportReviews } from '../operations/schema';
import { draftInput, normalizeTarget } from './draft';
import { evidenceRedactions, reportContributions, reportEvents, reportEvidence, reportOutbox, reports, reportSubmissions } from './schema';
import type { ReportStorage } from './storage';

import { forumPosts, forumRevisions } from '../community/schema';
import { canvasSnapshots, caseMembers, investigationCases } from '../cases/schema';
import { v7 } from 'uuid';

const dayMs = 86_400_000;
const editStates = new Set(['DRAFT', 'NEEDS_EVIDENCE', 'APPROVED']);
export type ReportActor = { id: string; alias: string; profileId: string; verifiedSince: Date | null };

export class ReportError extends Error {
  constructor(public status: number, public code: string, public details?: Record<string, unknown>) { super(code); }
}

export function dailyWindow(now: Date) {
  const shift = 7 * 3600000;
  const day = Math.floor((now.getTime() + shift) / dayMs);
  return { day: new Date(day * dayMs).toISOString().slice(0, 10), resetAt: new Date((day + 1) * dayMs - shift).toISOString() };
}

export function dailyLimit(now: Date, verifiedSince: Date, approvals: number, policy: QuotaPolicy = initialQuota) {
  const age = (now.getTime() - verifiedSince.getTime()) / dayMs;
  for (const tier of [policy.trusted, policy.established]) {
    if (age >= tier.days && approvals >= tier.approvals) return tier.limit;
  }
  return policy.base;
}

function schedule(now: Date) {
  return { expiresAt: new Date(now.getTime() + 90 * dayMs), remindAt: new Date(now.getTime() + 83 * dayMs) };
}

function view(row: typeof reports.$inferSelect): ReportView {
  return { id: row.publicId, caseId: row.caseId, version: row.version, state: row.state, fields: row.fields,
    updatedAt: row.updatedAt.toISOString(), expiresAt: row.expiresAt?.toISOString() ?? null };
}

function evidenceView(row: typeof reportEvidence.$inferSelect) {
  return { id: row.publicId, mime: row.mime, size: row.size, status: row.state, reason: row.reason };
}

function requireL2(actor: ReportActor): Date {
  if (!actor.verifiedSince) throw new ReportError(403, 'L2_REQUIRED');
  return actor.verifiedSince;
}

function requireVersion(row: typeof reports.$inferSelect, expected: number) {
  if (row.version !== expected) throw new ReportError(409, 'VERSION_CONFLICT', { currentVersion: row.version });
}

function checkFields(fields: ReportFields, hasEvidence: boolean) {
  const errors: Record<string, string> = {};
  if (!fields.target) errors.target = 'Isi tujuan pembayaran yang dilaporkan.';
  if (!categories.some(entry => entry.code === fields.category)) errors.category = 'Pilih kategori yang aktif.';
  if (!fields.relationship) errors.relationship = 'Pilih hubungan dengan kejadian.';
  if (!fields.chronology?.trim()) errors.chronology = 'Jelaskan kronologi kejadian.';
  if (!fields.loss) errors.loss = 'Pilih status kerugian.';
  if (fields.loss === 'KNOWN_AMOUNT') {
    if (!fields.amountMinor || BigInt(fields.amountMinor) <= 0n) errors.amountMinor = 'Nominal harus lebih dari nol.';
    if (!fields.currency) errors.currency = 'Pilih mata uang.';
  } else if (fields.amountMinor || fields.currency) {
    errors.amountMinor = 'Kosongkan nominal dan mata uang untuk status ini.';
  }
  if (!hasEvidence) errors.evidence = 'Lampirkan minimal satu bukti yang lolos pemindaian.';
  if (Object.keys(errors).length) throw new ReportError(422, 'REPORT_INCOMPLETE', { fieldErrors: errors });
}

export function createReports(pool: Pool, storage: ReportStorage, lookupKey: Buffer, clock = () => new Date()) {
  const db = drizzle(pool);
  type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

  async function owned(query: typeof db | Transaction, owner: string, publicId: string, lock = false) {
    const select = query.select().from(reports).where(and(eq(reports.ownerId, owner), eq(reports.publicId, publicId))).limit(1);
    const [row] = lock ? await select.for('update') : await select;
    if (!row) throw new ReportError(404, 'REPORT_NOT_FOUND');
    return row;
  }

  async function ownedEvidence(owner: string, publicId: string) {
    const [row] = await db.select({ item: reportEvidence, report: reports }).from(reportEvidence)
      .innerJoin(reports, eq(reportEvidence.reportId, reports.id))
      .where(and(eq(reportEvidence.publicId, publicId), isNull(reportEvidence.disputeId), eq(reports.ownerId, owner))).limit(1);
    if (!row) throw new ReportError(404, 'EVIDENCE_NOT_FOUND');
    return row;
  }

  async function reviewableEvidence(query: typeof db | Transaction, actorId: string, publicId: string) {
    const [entry] = await query.select({ item: reportEvidence, report: reports }).from(reportEvidence)
      .innerJoin(reports, eq(reportEvidence.reportId, reports.id)).where(eq(reportEvidence.publicId, publicId)).limit(1);
    if (!entry || entry.report.ownerId === actorId || !entry.report.firstSubmittedAt || entry.report.state === 'RETRACTED'
      || entry.item.state !== 'CLEAN') throw new ReportError(404, 'EVIDENCE_NOT_FOUND');
    if (entry.item.disputeId && (await query.select().from(disputes).where(and(eq(disputes.id, entry.item.disputeId),
      eq(disputes.claimant, actorId)))).length) throw new ReportError(404, 'EVIDENCE_NOT_FOUND');
    return entry;
  }

  function fieldsFor(input: z.infer<typeof draftInput>, previous?: typeof reports.$inferSelect) {
    const { target, ...fields } = input;
    const data: ReportFields = { ...fields, target: previous?.fields.target };
    let targetDigest = previous?.targetDigest ?? null;
    if (target === null) {
      data.target = undefined;
      targetDigest = null;
    } else if (target) {
      const normalized = normalizeTarget(lookupKey, target);
      if (!normalized) throw new ReportError(422, 'INVALID_TARGET', { fieldErrors: { target: 'Periksa jenis, penyedia, dan nomor atau payload.' } });
      data.target = normalized.field;
      targetDigest = normalized.digest;
    }
    if (data.loss && data.loss !== 'KNOWN_AMOUNT' && (data.amountMinor || data.currency)) {
      throw new ReportError(422, 'INVALID_LOSS', { fieldErrors: { amountMinor: 'Kosongkan nominal dan mata uang untuk status ini.' } });
    }
    if (!Object.values(data).some(Boolean)) throw new ReportError(422, 'EMPTY_DRAFT');
    return { fields: data, targetDigest };
  }

  return {
    async list(actor: ReportActor) {
      return (await db.select().from(reports).where(eq(reports.ownerId, actor.id))
        .orderBy(desc(reports.updatedAt)).limit(50)).map(view);
    },
    async read(actor: ReportActor, id: string) {
      const row = await owned(db, actor.id, id);
      const evidence = await db.select().from(reportEvidence).where(and(eq(reportEvidence.reportId, row.id), isNull(reportEvidence.disputeId)));
      const requests = row.state === 'NEEDS_EVIDENCE' ? await db.select({ reason: reportReviews.reason }).from(reportReviews)
        .where(and(eq(reportReviews.reportId, row.id), eq(reportReviews.decision, 'REQUEST_EVIDENCE')))
        .orderBy(desc(reportReviews.reportVersion)).limit(1) : [];
      return { ...view(row), evidence: evidence.map(evidenceView), reviewRequest: requests[0]?.reason };
    },
    async create(actor: ReportActor, input: z.infer<typeof draftInput>) {
      requireL2(actor);
      const now = clock();
      const [row] = await db.insert(reports).values({ ...fieldsFor(input), ownerId: actor.id, updatedAt: now, ...schedule(now) }).returning();
      return view(row);
    },
    async edit(actor: ReportActor, id: string, expectedVersion: number, input: z.infer<typeof draftInput>) {
      requireL2(actor);
      return db.transaction(async tx => {
        const row = await owned(tx, actor.id, id, true);
        requireVersion(row, expectedVersion);
        if (!editStates.has(row.state)) throw new ReportError(409, 'REPORT_LOCKED');
        const now = clock();
        const [updated] = await tx.update(reports).set({ ...fieldsFor(input, row), version: row.version + 1, updatedAt: now,
          ...(row.state === 'DRAFT' ? schedule(now) : {}) }).where(eq(reports.id, row.id)).returning();
        return view(updated);
      });
    },
    async submit(actor: ReportActor, id: string, expectedVersion: number, agreementVersion: string, key: string, response?: string) {
      const verifiedSince = requireL2(actor);
      const digest = createHash('sha256').update(JSON.stringify([id, expectedVersion, agreementVersion, response])).digest('hex');
      return db.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'report-owner:' + actor.id}, 0))`);
        const row = await owned(tx, actor.id, id, true);
        const [prior] = await tx.select().from(reportSubmissions).where(and(eq(reportSubmissions.ownerId, actor.id), eq(reportSubmissions.key, key)));
        if (prior) {
          if (prior.requestHash !== digest) throw new ReportError(409, 'IDEMPOTENCY_CONFLICT');
          return prior.result;
        }
        requireVersion(row, expectedVersion);
        if (!editStates.has(row.state)) throw new ReportError(409, 'REPORT_LOCKED');
        if (agreementVersion !== agreement.version) throw new ReportError(422, 'AGREEMENT_REQUIRED');
        const evidence = await tx.select({ id: reportEvidence.id }).from(reportEvidence)
          .where(and(eq(reportEvidence.reportId, row.id), isNull(reportEvidence.disputeId), eq(reportEvidence.state, 'CLEAN')));
        checkFields(row.fields, evidence.length > 0);
        if (row.state === 'NEEDS_EVIDENCE' && !response) {
          const [priorSubmission] = await tx.select({ details: reportEvents.details }).from(reportEvents).where(and(
            eq(reportEvents.reportId, row.id), eq(reportEvents.action, 'SUBMITTED'))).orderBy(desc(reportEvents.version)).limit(1);
          const priorEvidence = Array.isArray(priorSubmission?.details.evidence) ? priorSubmission.details.evidence : [];
          if (evidence.every(item => priorEvidence.includes(item.id))) throw new ReportError(422, 'REPORT_INCOMPLETE', {
            fieldErrors: { evidence: 'Tambahkan bukti baru yang lolos pemindaian atau isi tanggapan untuk moderator.' },
          });
        }
        if (!row.fields.target || !row.targetDigest) throw new ReportError(422, 'INVALID_TARGET');

        const now = clock();
        const [contribution] = await tx.select().from(reportContributions).where(eq(reportContributions.ownerId, actor.id));
        if (contribution?.suspendedUntil && contribution.suspendedUntil > now) throw new ReportError(403, 'CONTRIBUTION_SUSPENDED');
        const [approvals] = await tx.select({ total: count() }).from(reports)
          .where(and(eq(reports.ownerId, actor.id), sql`(exists (select 1 from public.checker_publications p
            where p.report_id=${reports.id} and p.state='APPROVED') or (${reports.state}='APPROVED'
            and not exists (select 1 from public.checker_publications p where p.report_id=${reports.id})))`));
        const override = contribution?.overrideUntil && contribution.overrideUntil > now ? contribution.overrideLimit : null;
        const [config] = await tx.select().from(quotaPolicies).orderBy(desc(quotaPolicies.version)).limit(1);
        const policy = config?.policy ?? initialQuota;
        const accountLimit = override ?? dailyLimit(now, verifiedSince, approvals.total, policy);
        const limit = policy.backlog && new Date(policy.backlog.until) > now ? Math.min(accountLimit, policy.backlog.limit) : accountLimit;
        const { day, resetAt } = dailyWindow(now);
        const [usage] = await tx.select({ total: count() }).from(reportSubmissions)
          .where(and(eq(reportSubmissions.ownerId, actor.id), eq(reportSubmissions.day, day)));
        if (usage.total >= limit) throw new ReportError(429, 'REPORT_QUOTA_EXHAUSTED', { resetAt });

        const { type, namespace } = row.fields.target;
        await tx.insert(checkerIdentifiers).values({ type, namespace, digest: row.targetDigest }).onConflictDoNothing();
        let caseId = row.caseId;
        if (!caseId) {
          const description = row.fields.chronology!.trim();
          const title = description.slice(0, 100);
          const [created] = await tx.insert(investigationCases).values({ ownerId: actor.id, title, description }).returning();
          caseId = created.id;
          await tx.insert(forumPosts).values({ id: caseId, caseId, authorId: actor.id, alias: actor.alias, publicVersion: 1 });
          await tx.insert(forumRevisions).values({ postId: caseId, version: 1, title: 'Diskusi kasus',
            body: 'Ruang diskusi dibuka saat laporan dikirim.', state: 'VISIBLE' });
          await tx.insert(caseMembers).values({ caseId, userId: actor.id, publicUserId: actor.profileId,
            alias: actor.alias, role: 'owner', accepted: true });
          await tx.insert(canvasSnapshots).values({ caseId, version: created.version, actorId: actor.id, action: 'created',
            content: { nodes: [{ id: v7(), kind: 'EVENT', label: title, position: { x: 0, y: 0 },
              status: 'proposal', sources: [{ kind: 'report', id: row.publicId }] }], edges: [], events: [] } });
        }
        const result = { id: row.publicId, caseId, version: row.version + 1, state: 'PENDING_REVIEW' as const };
        await tx.update(reports).set({ caseId, version: result.version, state: result.state, updatedAt: now, expiresAt: null, remindAt: null,
          firstSubmittedAt: row.firstSubmittedAt ?? now }).where(eq(reports.id, row.id));
        await tx.insert(reportSubmissions).values({ ownerId: actor.id, key, requestHash: digest, result, day, agreementVersion, acceptedAt: now });
        await tx.insert(reportEvents).values({ reportId: row.id, actorId: actor.id, action: 'SUBMITTED', version: result.version,
          details: { fields: row.fields, targetDigest: row.targetDigest, evidence: evidence.map(item => item.id), ...(response ? { response } : {}) } });
        await tx.insert(reportOutbox).values({ topic: 'REPORT_SUBMITTED', resourceId: row.id, version: result.version });
        return result;
      });
    },
    async withdraw(actor: ReportActor, id: string, expectedVersion: number, reason: string) {
      return db.transaction(async tx => {
        const row = await owned(tx, actor.id, id, true);
        requireVersion(row, expectedVersion);
        if (!row.firstSubmittedAt || row.state === 'RETRACTED') throw new ReportError(409, 'REPORT_LOCKED');
        const [updated] = await tx.update(reports).set({ state: 'RETRACTED', updatedAt: clock(), version: row.version + 1 })
          .where(eq(reports.id, row.id)).returning();
        await tx.update(checkerPublications).set({ state: 'WITHDRAWN' }).where(eq(checkerPublications.reportId, row.id));
        await tx.insert(reportEvents).values({ reportId: row.id, actorId: actor.id, action: 'WITHDRAWN', version: updated.version, details: { reason } });
        await tx.insert(reportOutbox).values({ topic: 'REPORT_WITHDRAWN', resourceId: row.id, version: updated.version });
        return view(updated);
      });
    },
    async intent(actor: ReportActor, id: string, mime: string, size: number) {
      requireL2(actor);
      if (size < 1 || size > evidenceLimit(mime)) throw new ReportError(422, 'EVIDENCE_SIZE_INVALID');
      return db.transaction(async tx => {
        const row = await owned(tx, actor.id, id, true);
        if (!editStates.has(row.state) && row.state !== 'PENDING_REVIEW') throw new ReportError(409, 'REPORT_LOCKED');
        const now = clock();
        const [uploads] = await tx.select({ total: count() }).from(reportEvidence)
          .where(and(eq(reportEvidence.reportId, row.id), isNull(reportEvidence.disputeId), sql`(${reportEvidence.state} IN ('QUEUED', 'CLEAN') OR (${reportEvidence.state} = 'AWAITING_UPLOAD' AND ${reportEvidence.expiresAt} > ${now.toISOString()}))`));
        if (uploads.total >= evidenceMaxFiles) throw new ReportError(422, 'EVIDENCE_LIMIT');
        const [item] = await tx.insert(reportEvidence).values({ reportId: row.id, mime, size,
          quarantineKey: storage.prefix + 'quarantine/' + randomUUID(), expiresAt: new Date(now.getTime() + 5 * 60000) }).returning();
        return { ...evidenceView(item), uploadUrl: '/api/v1/evidence/' + item.publicId + '/content', expiresAt: item.expiresAt.toISOString() };
      });
    },
    async upload(actor: ReportActor, evidenceId: string, mime: string, bytes: Buffer) {
      requireL2(actor);
      const { item, report } = await ownedEvidence(actor.id, evidenceId);
      if (item.state !== 'AWAITING_UPLOAD' || item.expiresAt <= clock() || report.state === 'RETRACTED') {
        throw new ReportError(409, 'EVIDENCE_EXPIRED');
      }
      if (mime !== item.mime || bytes.length !== item.size) throw new ReportError(422, 'EVIDENCE_MISMATCH');
      const checksum = createHash('sha256').update(bytes).digest('hex');
      await storage.upload(item.quarantineKey, mime, bytes);
      const [updated] = await db.update(reportEvidence).set({ receivedAt: clock(), sha256: checksum }).where(and(
        eq(reportEvidence.id, item.id), eq(reportEvidence.state, 'AWAITING_UPLOAD'),
        sql`${reportEvidence.expiresAt} > ${clock().toISOString()}`,
      )).returning();
      if (!updated) throw new ReportError(409, 'EVIDENCE_EXPIRED');
      return evidenceView(updated);
    },
    async complete(actor: ReportActor, evidenceId: string, requestId?: string) {
      requireL2(actor);
      const { item, report } = await ownedEvidence(actor.id, evidenceId);
      return db.transaction(async tx => {
        const [owner] = await tx.select().from(reports).where(eq(reports.id, report.id)).for('update');
        if (owner.state === 'RETRACTED') throw new ReportError(409, 'REPORT_LOCKED');
        const [fresh] = await tx.select().from(reportEvidence).where(eq(reportEvidence.id, item.id)).for('update');
        if (fresh.state !== 'AWAITING_UPLOAD') return evidenceView(fresh);
        const now = clock();
        if (fresh.expiresAt <= now || !fresh.receivedAt || !fresh.sha256) throw new ReportError(409, 'EVIDENCE_NOT_READY');
        const [updated] = await tx.update(reportEvidence).set({ state: 'QUEUED' }).where(eq(reportEvidence.id, item.id)).returning();
        await tx.insert(reportOutbox).values({ topic: 'EVIDENCE_SCAN', resourceId: item.id, version: 1, requestId });
        if (owner.state === 'DRAFT') await tx.update(reports).set({ updatedAt: now, ...schedule(now) }).where(eq(reports.id, owner.id));
        return evidenceView(updated);
      });
    },
    async status(actor: ReportActor, id: string) {
      return evidenceView((await ownedEvidence(actor.id, id)).item);
    },
    async preview(actorId: string, evidenceId: string) {
      const { item } = await reviewableEvidence(db, actorId, evidenceId);
      if (!item.derivativeKey) throw new ReportError(422, 'PDF_SUMMARY_ONLY');
      return { url: await storage.access(item.derivativeKey, 'inline'), expiresIn: 60 };
    },
    async staffOriginal(actorId: string, evidenceId: string, requestId: string, reason: string) {
      return db.transaction(async tx => {
        const { item, report } = await reviewableEvidence(tx, actorId, evidenceId);
        if (!item.originalKey) throw new ReportError(404, 'EVIDENCE_NOT_FOUND');
        await tx.insert(operationsAudit).values({ actorId, action: 'PRIVATE_EVIDENCE_VIEWED', subject: report.publicId,
          reason, requestId, details: { evidenceId: item.publicId, version: report.version } });
        return { url: await storage.access(item.originalKey), expiresIn: 60 };
      });
    },
    async startRedaction(actorId: string, evidenceId: string, rectangles: RedactionRectangle[], requestId?: string) {
      return db.transaction(async tx => {
        const entry = await reviewableEvidence(tx, actorId, evidenceId);
        if (!entry.item.derivativeKey) throw new ReportError(422, 'PDF_SUMMARY_ONLY');
        const [redaction] = await tx.insert(evidenceRedactions).values({ actorId, evidenceId: entry.item.id, rectangles }).returning();
        await tx.insert(reportOutbox).values({ topic: 'EVIDENCE_REDACT', resourceId: redaction.id, version: 1, requestId });
        await tx.insert(reportEvents).values({ reportId: entry.report.id, actorId, action: 'REDACTION_REQUESTED',
          version: entry.report.version, details: { redactionId: redaction.id } });
        return { id: redaction.publicId, status: redaction.state };
      });
    },
    async redaction(actorId: string, evidenceId: string, id: string) {
      await reviewableEvidence(db, actorId, evidenceId);
      const [entry] = await db.select({ item: evidenceRedactions, report: reports }).from(evidenceRedactions)
        .innerJoin(reportEvidence, eq(evidenceRedactions.evidenceId, reportEvidence.id))
        .innerJoin(reports, eq(reportEvidence.reportId, reports.id))
        .where(and(eq(evidenceRedactions.publicId, id), eq(reportEvidence.publicId, evidenceId))).limit(1);
      if (!entry || entry.report.ownerId === actorId || entry.report.state === 'RETRACTED') throw new ReportError(404, 'EVIDENCE_NOT_FOUND');
      const url = entry.item.state === 'READY' && entry.item.objectKey ? await storage.access(entry.item.objectKey, 'inline') : undefined;
      return { status: entry.item.state, url, expiresIn: url ? 60 : undefined };
    },
    async access(actor: ReportActor, id: string) {
      const { item, report } = await ownedEvidence(actor.id, id);
      if (item.state !== 'CLEAN' || !item.originalKey || report.state === 'RETRACTED') throw new ReportError(404, 'EVIDENCE_NOT_FOUND');
      return { url: await storage.access(item.originalKey), expiresIn: 60 };
    },
  };
}
