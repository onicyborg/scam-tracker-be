import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { MAX_QRIS_BYTES } from '../../contracts/qris-v1';
import { type Actor, need, SOURCE_AUTHOR, unknownPersona } from '../core/actor';
import { AppError, parse } from '../core/errors';
import { paged, paging } from '../core/paging';
import { attachments, intelItems, reports, sourceCases, sourceCorrections, sourceTargets } from '../schema';
import { audit, notify, type Context, type Tx } from './context';
import { normalizeIdentifier, providerLabel, sourceLabel, sourcePlatforms, type SourcePlatform } from './reference';
import { newCode } from './reports';

/**
 * Public-source cases: scam warnings a Super Admin copied by hand from public posts, each backed by evidence
 * such as a transfer receipt. They are not reports: nobody owns them, the checker shows them in their own block
 * with the month and a short modus only, and anyone signed in can ask for a correction.
 * Each case also owns a room: a PUBLIC_SOURCE row in reports, so the discussion, canvas and PDF export of reports
 * work unchanged. The room has no reporter (SOURCE_AUTHOR) and is never listed or counted as a report.
 */
const sourceKinds = ['BANK', 'WALLET', 'PHONE', 'QRIS'] as const;
/** A QRIS is kept by its NMID, the key the QRIS checker matches on; a post often shows only the printed NMID. */
const nmidOnly = /^ID[0-9]{13}$/;
const platformCodes = Object.keys(sourcePlatforms) as [SourcePlatform, ...SourcePlatform[]];
/** The platform a link belongs to; any other https page counts as WEB. */
const platformOf = (url: URL): SourcePlatform =>
  platformCodes.find(code => sourcePlatforms[code].hosts?.test(url.hostname)) ?? 'WEB';

const createInput = z.object({
  /** Optional: read from the link when left out. */
  source: z.enum(platformCodes).optional(),
  sourceUrl: z.string().trim().max(500).refine(value => URL.canParse(value) && new URL(value).protocol === 'https:', 'Tautan harus diawali https://.'),
  postedOn: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Format bulan YYYY-MM.'),
  modus: z.string().trim().min(3, 'Isi modus singkat.').max(120, 'Maksimal 120 karakter.'),
  note: z.string().trim().max(1000).optional(),
  evidenceIds: z.array(z.uuid()).min(1, 'Lampirkan minimal satu bukti.').max(6),
  targets: z.array(z.object({ type: z.enum(sourceKinds), provider: z.string().max(40).optional(), value: z.string().max(MAX_QRIS_BYTES) }).strict()
    .refine(t => t.type === 'QRIS' || t.value.length <= 40, { path: ['value'], message: 'Maksimal 40 karakter.' }))
    .min(1, 'Isi minimal satu tujuan pembayaran atau nomor.').max(5),
}).strict();

const reasonInput = (min: number, message: string) => z.string().trim().min(min, message).max(2000);

const monthOf = (day: string) => day.slice(0, 7);
export const SOURCE_RELATION = 'Tujuan pembayaran atau kontak yang disebut di unggahan';

/** Creates the room of a new case: the case is the canvas root and each recorded number an approved child. */
async function createRoom(tx: Tx, c: typeof sourceCases.$inferSelect, targets: { kind: string; provider: string | null; identifier: string }[]) {
  let room: typeof reports.$inferSelect | undefined;
  for (let attempt = 0; !room && attempt < 5; attempt++) {
    [room] = await tx.insert(reports).values({
      code: newCode(), authorId: SOURCE_AUTHOR, title: c.modus, category: 'LAINNYA', story: c.modus, kind: 'PUBLIC_SOURCE',
      agreementVersion: 'PUBLIC_SOURCE', agreedAt: c.createdAt, idempotencyKey: c.id,
    }).onConflictDoNothing().returning();
  }
  if (!room) throw new AppError(503, 'REPORT_CODE_UNAVAILABLE');
  const decided = { status: 'APPROVED' as const, authorId: SOURCE_AUTHOR, decidedBy: SOURCE_AUTHOR, decidedAt: c.createdAt };
  const [root] = await tx.insert(intelItems).values({ reportId: room.id, parentId: null, kind: 'REPORT', label: c.modus, ...decided }).returning();
  for (const t of targets) {
    await tx.insert(intelItems).values({ reportId: room.id, parentId: root.id, kind: t.kind, label: t.identifier, provider: t.provider,
      identifier: t.identifier, relation: SOURCE_RELATION, ...decided });
  }
  await tx.update(sourceCases).set({ reportId: room.id }).where(eq(sourceCases.id, c.id));
  return room;
}

/** Keeps the room's visibility in step with its case. */
async function syncRoom(tx: Tx, caseId: string, hidden: boolean, reason: string | null) {
  const [c] = await tx.select({ reportId: sourceCases.reportId }).from(sourceCases).where(eq(sourceCases.id, caseId));
  if (!c?.reportId) return null;
  const [room] = await tx.update(reports).set({ status: hidden ? 'HIDDEN' : 'PUBLISHED', hiddenReason: hidden ? reason : null, updatedAt: new Date() })
    .where(eq(reports.id, c.reportId)).returning({ code: reports.code });
  return room?.code ?? null;
}
const addMonths = (day: string, months: number) => {
  const date = new Date(day + 'T00:00:00Z');
  date.setUTCMonth(date.getUTCMonth() + months);
  return date.toISOString().slice(0, 10);
};

export function createSources(ctx: Context) {
  const { db } = ctx;

  async function targetsOf(caseIds: string[]) {
    if (!caseIds.length) return new Map<string, (typeof sourceTargets.$inferSelect)[]>();
    const rows = await db.select().from(sourceTargets).where(inArray(sourceTargets.caseId, caseIds)).orderBy(sourceTargets.id);
    const map = new Map<string, typeof rows>();
    for (const row of rows) map.set(row.caseId, [...(map.get(row.caseId) ?? []), row]);
    return map;
  }

  const targetView = (t: typeof sourceTargets.$inferSelect) => ({
    type: t.kind, provider: t.provider, providerLabel: providerLabel(t.kind, t.provider), identifier: t.identifier,
  });

  async function superAdmins() {
    const { rows } = await ctx.vault.query<{ userId: string }>("SELECT user_id AS \"userId\" FROM identity_vault.staff_roles WHERE role = 'SUPER_ADMIN'");
    return rows.map(r => r.userId);
  }

  return {
    /** Active cases for one normalized identifier, shaped for the public checker. */
    async lookup(kind: string, provider: string | null, identifier: string) {
      if (!(sourceKinds as readonly string[]).includes(kind)) return [];
      const rows = await db.selectDistinct({ c: sourceCases, code: reports.code }).from(sourceTargets).innerJoin(sourceCases, eq(sourceCases.id, sourceTargets.caseId))
        .leftJoin(reports, eq(reports.id, sourceCases.reportId))
        .where(and(eq(sourceTargets.kind, kind as typeof sourceKinds[number]),
          provider ? eq(sourceTargets.provider, provider) : sql`${sourceTargets.provider} IS NULL`,
          eq(sourceTargets.identifier, identifier), eq(sourceCases.status, 'ACTIVE')))
        .orderBy(desc(sourceCases.id)).limit(10);
      return rows.map(({ c, code }) => ({ id: c.id, code, source: c.source, sourceLabel: sourceLabel(c.source), postedMonth: monthOf(c.postedOn), modus: c.modus }));
    },

    async create(actorInput: Actor | null, body: unknown) {
      const actor = need(actorInput, 'super');
      const input = parse(createInput, body);
      const detected = platformOf(new URL(input.sourceUrl));
      // A stated platform must match the link, so a case is never shown under the wrong site; WEB accepts any page.
      if (input.source && input.source !== 'WEB' && input.source !== detected) {
        throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { sourceUrl: `Tautan bukan unggahan ${sourceLabel(input.source)}.` } });
      }
      const source = input.source ?? detected;
      const targets = new Map<string, { kind: typeof sourceKinds[number]; provider: string | null; identifier: string }>();
      input.targets.forEach((target, index) => {
        try {
          const nmid = target.value.trim().replace(/\s+/g, '').toUpperCase();
          const normalized = target.type === 'QRIS' && nmidOnly.test(nmid)
            ? { provider: null, identifier: nmid }
            : normalizeIdentifier(target.type, target.type === 'QRIS' ? null : target.provider ?? null, target.value);
          targets.set([target.type, normalized.provider, normalized.identifier].join('|'),
            { kind: target.type, provider: normalized.provider, identifier: normalized.identifier! });
        } catch (error) {
          const [field, message] = Object.entries((error instanceof AppError && error.details?.fieldErrors as Record<string, string>) || { value: 'Data tidak valid.' })[0];
          throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { [`targets.${index}.${field}`]: message } });
        }
      });
      const evidenceIds = [...new Set(input.evidenceIds)];
      const files = await db.select().from(attachments).where(and(inArray(attachments.id, evidenceIds), eq(attachments.purpose, 'SOURCE')));
      if (files.length !== evidenceIds.length) throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { evidenceIds: 'Bukti tidak ditemukan.' } });
      if (files.some(f => f.scanStatus !== 'CLEAN')) throw new AppError(409, 'EVIDENCE_NOT_READY');
      const [used] = await db.select({ id: sourceCases.id }).from(sourceCases).where(sql`${sourceCases.evidenceIds} && ARRAY[${sql.join(evidenceIds.map(e => sql`${e}`), sql`, `)}]::uuid[]`).limit(1);
      if (used) throw new AppError(409, 'EVIDENCE_ALREADY_USED');
      const postedOn = input.postedOn + '-01';
      const created = await db.transaction(async tx => {
        const [row] = await tx.insert(sourceCases).values({
          source, sourceUrl: input.sourceUrl, postedOn, modus: input.modus, note: input.note || null,
          evidenceIds, createdBy: actor.id, reviewAt: addMonths(postedOn, 12),
        }).returning();
        await tx.insert(sourceTargets).values([...targets.values()].map(t => ({ caseId: row.id, ...t })));
        const room = await createRoom(tx, row, [...targets.values()]);
        await audit(tx, actor.id, 'SOURCE_CASE_CREATED', 'SOURCE_CASE', row.id, null, { targets: targets.size, evidence: evidenceIds.length, room: room.code });
        return row;
      });
      return this.detail(actor, created.id);
    },

    async list(actorInput: Actor | null, query: { status?: unknown; q?: unknown; kind?: unknown; cursor?: unknown; page?: unknown; pageSize?: unknown }) {
      need(actorInput, 'super');
      const status = parse(z.enum(['ACTIVE', 'HIDDEN', 'REVIEW_DUE']).default('ACTIVE'), query.status);
      const q = query.q ? parse(z.string().trim().max(40), query.q).replace(/[ .+-]/g, '') : '';
      const kind = query.kind ? parse(z.enum(sourceKinds), query.kind) : undefined;
      const p = paging(query);
      const where = and(
        status === 'REVIEW_DUE' ? and(eq(sourceCases.status, 'ACTIVE'), sql`${sourceCases.reviewAt} <= current_date`) : eq(sourceCases.status, status),
        q ? sql`EXISTS (SELECT 1 FROM source_targets t WHERE t.case_id = ${sourceCases.id} AND t.identifier LIKE ${'%' + q.replace(/[\\%_]/g, '\\$&') + '%'})` : undefined,
        kind ? sql`EXISTS (SELECT 1 FROM source_targets t WHERE t.case_id = ${sourceCases.id} AND t.kind = ${kind})` : undefined,
      );
      const [rows, [{ total }]] = await Promise.all([
        db.select().from(sourceCases).where(and(where, p.cursor ? lt(sourceCases.id, p.cursor) : undefined))
          .orderBy(desc(sourceCases.id)).limit(p.pageSize + 1).offset(p.offset),
        db.select({ total: sql<number>`count(*)::int` }).from(sourceCases).where(where),
      ]);
      const page = rows.slice(0, p.pageSize);
      const targets = await targetsOf(page.map(r => r.id));
      const open = page.length ? await db.select({ caseId: sourceCorrections.caseId, n: sql<number>`count(*)::int` }).from(sourceCorrections)
        .where(and(inArray(sourceCorrections.caseId, page.map(r => r.id)), eq(sourceCorrections.status, 'OPEN'))).groupBy(sourceCorrections.caseId) : [];
      const openBy = new Map(open.map(o => [o.caseId, o.n]));
      return paged(rows, p, total, page.map(c => ({
        id: c.id, source: c.source, sourceLabel: sourceLabel(c.source), postedMonth: monthOf(c.postedOn), modus: c.modus, status: c.status,
        reviewDue: c.status === 'ACTIVE' && c.reviewAt <= new Date().toISOString().slice(0, 10),
        targets: (targets.get(c.id) ?? []).map(targetView), openCorrections: openBy.get(c.id) ?? 0, createdAt: c.createdAt.toISOString(),
      })));
    },

    async detail(actorInput: Actor | null, id: string) {
      need(actorInput, 'super');
      const [c] = await db.select().from(sourceCases).where(eq(sourceCases.id, parse(z.uuid(), id)));
      if (!c) throw new AppError(404, 'SOURCE_CASE_NOT_FOUND');
      const [targets, files, corrections, [room]] = await Promise.all([
        targetsOf([c.id]),
        db.select({ id: attachments.id, name: attachments.name, mime: attachments.mime }).from(attachments).where(inArray(attachments.id, c.evidenceIds)),
        db.select().from(sourceCorrections).where(eq(sourceCorrections.caseId, c.id)).orderBy(desc(sourceCorrections.id)).limit(50),
        c.reportId ? db.select({ code: reports.code }).from(reports).where(eq(reports.id, c.reportId)) : [],
      ]);
      const personas = await ctx.actors.personas([c.createdBy, ...corrections.map(r => r.reporterId)]);
      return {
        id: c.id, source: c.source, sourceLabel: sourceLabel(c.source), sourceUrl: c.sourceUrl, postedMonth: monthOf(c.postedOn), modus: c.modus, note: c.note,
        status: c.status, hiddenReason: c.hiddenReason, reviewAt: c.reviewAt, createdAt: c.createdAt.toISOString(), roomCode: room?.code ?? null,
        createdBy: personas.get(c.createdBy) ?? unknownPersona,
        targets: (targets.get(c.id) ?? []).map(targetView),
        evidence: c.evidenceIds.flatMap(eid => { const f = files.find(x => x.id === eid); return f ? [f] : []; }),
        corrections: corrections.map(r => ({
          id: r.id, reason: r.reason, status: r.status, resolution: r.resolution, createdAt: r.createdAt.toISOString(),
          reporter: personas.get(r.reporterId) ?? unknownPersona,
        })),
      };
    },

    async setHidden(actorInput: Actor | null, id: string, body: unknown) {
      const actor = need(actorInput, 'super');
      const input = parse(z.object({ hidden: z.boolean(), reason: reasonInput(5, 'Tulis alasan minimal 5 karakter.') }).strict(), body);
      const caseId = parse(z.uuid(), id);
      await db.transaction(async tx => {
        const [row] = await tx.update(sourceCases).set({ status: input.hidden ? 'HIDDEN' : 'ACTIVE', hiddenReason: input.hidden ? input.reason : null,
          // Restoring after a review starts a fresh 12-month period.
          ...(input.hidden ? {} : { reviewAt: addMonths(new Date().toISOString().slice(0, 10), 12) }), updatedAt: new Date() })
          .where(eq(sourceCases.id, caseId)).returning({ id: sourceCases.id });
        if (!row) throw new AppError(404, 'SOURCE_CASE_NOT_FOUND');
        await audit(tx, actor.id, input.hidden ? 'SOURCE_CASE_HIDDEN' : 'SOURCE_CASE_RESTORED', 'SOURCE_CASE', caseId, input.reason);
        return syncRoom(tx, caseId, input.hidden, input.reason);
      }).then(code => { if (code) ctx.emit(code, 'report'); });
      return this.detail(actor, caseId);
    },

    /** Anyone signed in may say a public-source case is wrong; every Super Admin is told. */
    async requestCorrection(actorInput: Actor | null, id: string, body: unknown) {
      const actor = need(actorInput, 'member');
      const input = parse(z.object({ reason: reasonInput(20, 'Jelaskan minimal 20 karakter agar bisa kami tinjau.') }).strict(), body);
      await ctx.limit('source-correction', actor.id, 10, 3600);
      const caseId = parse(z.uuid(), id);
      const [c] = await db.select({ id: sourceCases.id }).from(sourceCases).where(and(eq(sourceCases.id, caseId), eq(sourceCases.status, 'ACTIVE')));
      if (!c) throw new AppError(404, 'SOURCE_CASE_NOT_FOUND');
      const admins = await superAdmins();
      const row = await db.transaction(async tx => {
        const [inserted] = await tx.insert(sourceCorrections).values({ caseId, reporterId: actor.id, reason: input.reason })
          .onConflictDoNothing().returning({ id: sourceCorrections.id });
        if (inserted) {
          for (const admin of admins) {
            await notify(tx, admin, 'SOURCE_CORRECTION', 'Permintaan koreksi info sumber publik', input.reason.slice(0, 120));
          }
        }
        return inserted;
      });
      return { id: row?.id ?? null, received: true };
    },

    async corrections(actorInput: Actor | null, query: { status?: unknown; page?: unknown; pageSize?: unknown }) {
      need(actorInput, 'super');
      const status = parse(z.enum(['OPEN', 'RESOLVED', 'DISMISSED']).default('OPEN'), query.status);
      const p = paging({ page: query.page, pageSize: query.pageSize });
      const [found, [{ total }]] = await Promise.all([
        db.select({ r: sourceCorrections, c: sourceCases }).from(sourceCorrections)
          .innerJoin(sourceCases, eq(sourceCases.id, sourceCorrections.caseId))
          .where(eq(sourceCorrections.status, status)).orderBy(desc(sourceCorrections.id)).limit(p.pageSize + 1).offset(p.offset),
        db.select({ total: sql<number>`count(*)::int` }).from(sourceCorrections).where(eq(sourceCorrections.status, status)),
      ]);
      const rows = found.slice(0, p.pageSize);
      const targets = await targetsOf([...new Set(rows.map(x => x.c.id))]);
      const personas = await ctx.actors.personas(rows.map(x => x.r.reporterId));
      return paged(found.map(x => x.r), p, total, rows.map(({ r, c }) => ({
        id: r.id, reason: r.reason, status: r.status, resolution: r.resolution, createdAt: r.createdAt.toISOString(),
        reporter: personas.get(r.reporterId) ?? unknownPersona,
        case: { id: c.id, modus: c.modus, status: c.status, postedMonth: monthOf(c.postedOn), targets: (targets.get(c.id) ?? []).map(targetView) },
      })));
    },

    async resolveCorrection(actorInput: Actor | null, id: string, body: unknown) {
      const actor = need(actorInput, 'super');
      const input = parse(z.object({ action: z.enum(['HIDE_CASE', 'KEEP']), resolution: reasonInput(5, 'Tulis catatan minimal 5 karakter.') }).strict(), body);
      const correctionId = parse(z.uuid(), id);
      let roomCode: string | null = null;
      await db.transaction(async tx => {
        const [row] = await tx.select().from(sourceCorrections).where(eq(sourceCorrections.id, correctionId)).for('update');
        if (!row) throw new AppError(404, 'CORRECTION_NOT_FOUND');
        if (row.status !== 'OPEN') throw new AppError(409, 'CORRECTION_CLOSED');
        const hide = input.action === 'HIDE_CASE';
        const now = new Date();
        await tx.update(sourceCorrections).set({ status: hide ? 'RESOLVED' : 'DISMISSED', resolution: input.resolution, resolvedBy: actor.id, resolvedAt: now })
          .where(eq(sourceCorrections.id, row.id));
        if (hide) {
          await tx.update(sourceCases).set({ status: 'HIDDEN', hiddenReason: 'Koreksi diterima: ' + input.resolution, updatedAt: now }).where(eq(sourceCases.id, row.caseId));
          roomCode = await syncRoom(tx, row.caseId, true, 'Koreksi diterima: ' + input.resolution);
          // Other open requests about the same case are settled by the same decision.
          await tx.update(sourceCorrections).set({ status: 'RESOLVED', resolution: input.resolution, resolvedBy: actor.id, resolvedAt: now })
            .where(and(eq(sourceCorrections.caseId, row.caseId), eq(sourceCorrections.status, 'OPEN')));
        }
        await audit(tx, actor.id, hide ? 'SOURCE_CORRECTION_ACCEPTED' : 'SOURCE_CORRECTION_DISMISSED', 'SOURCE_CASE', row.caseId, input.resolution, { correctionId: row.id });
        await notify(tx, row.reporterId, 'SOURCE_CORRECTION_DECIDED', hide ? 'Koreksimu diterima' : 'Koreksimu sudah ditinjau',
          hide ? 'Info sumber publik yang kamu laporkan sudah disembunyikan. ' + input.resolution : input.resolution);
      });
      if (roomCode) ctx.emit(roomCode, 'report');
      return { ok: true };
    },
  };
}
