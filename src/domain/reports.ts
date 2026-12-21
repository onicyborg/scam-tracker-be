import { randomInt } from 'node:crypto';
import { and, asc, desc, eq, ilike, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { type Actor, need, unknownPersona } from '../core/actor';
import { AppError, parse } from '../core/errors';
import { paged, paging } from '../core/paging';
import { attachments, intelItems, messages, reports, sourceCases } from '../schema';
import { audit, notify, type Context, type Tx } from './context';
import { AGREEMENT_VERSION, categories, district, intelKinds, mask, maskName, normalizeIdentifier, providerLabel, sourceLabel, type Normalized } from './reference';

const alphabet = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const newCode = () => 'ST' + Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('');
export const codeSchema = z.string().regex(/^ST[2-9A-HJKMNP-Z]{6}$/, 'Kode laporan tidak valid.');

const identifierKinds = ['BANK', 'WALLET', 'QRIS', 'PHONE', 'WEBSITE', 'SOCIAL'] as const;
/** Kinds whose identifier is masked for viewers without a verified email; their images and recipient names follow the same rule. */
const maskedKinds = new Set(['BANK', 'WALLET', 'QRIS', 'PHONE']);
const ownerName = z.string().trim().max(80, 'Nama maksimal 80 karakter.').nullish();
/** An approximate point inside Indonesia, stored rounded to 3 decimals (about 100 m). */
const point = z.object({
  lat: z.number().min(-12, 'Titik harus berada di Indonesia.').max(7, 'Titik harus berada di Indonesia.'),
  lng: z.number().min(94, 'Titik harus berada di Indonesia.').max(142, 'Titik harus berada di Indonesia.'),
}).strict().nullish();
const round = (value: number) => Math.round(value * 1000) / 1000;
const target = z.object({
  kind: z.enum(identifierKinds),
  provider: z.string().max(40).nullish(),
  value: z.string().trim().min(1, 'Wajib diisi.').max(1024),
  ownerName,
  attachmentId: z.uuid().nullish(),
}).strict();

/** Recipient name is typed by the reporter for bank and e-wallet; a QRIS carries its merchant name and city itself. */
function extras(kind: string, normalized: Normalized, name: string | null | undefined) {
  if (kind === 'QRIS') return normalized.details ?? null;
  if ((kind === 'BANK' || kind === 'WALLET') && name) return { ownerName: name };
  return null;
}

export const createReportInput = z.object({
  title: z.string().trim().min(8, 'Judul minimal 8 karakter.').max(120, 'Judul maksimal 120 karakter.'),
  category: z.enum(categories.map(c => c.code) as [string, ...string[]], { message: 'Pilih kategori.' }),
  story: z.string().trim().min(40, 'Ceritakan kronologi minimal 40 karakter.').max(5000, 'Kronologi maksimal 5000 karakter.'),
  incidentDate: z.iso.date().nullish(),
  lossAmount: z.number().int().min(0).max(1e13).nullish(),
  districtCode: z.string().max(20).nullish(),
  point,
  targets: z.array(target).min(1, 'Tambahkan minimal satu tujuan pembayaran atau kontak pelaku.').max(10),
  attachmentIds: z.array(z.uuid()).min(1, 'Lampirkan minimal satu bukti.').max(10, 'Maksimal 10 bukti.'),
  agreeTerms: z.literal(true, { message: 'Setujui syarat dan ketentuan.' }),
  agreePrivacy: z.literal(true, { message: 'Setujui kebijakan privasi.' }),
}).strict();

export const intelInput = z.object({
  parentId: z.uuid({ message: 'Pilih informasi yang terkait.' }),
  kind: z.enum(intelKinds.map(k => k.code) as [string, ...string[]], { message: 'Pilih jenis informasi.' }),
  provider: z.string().max(40).nullish(),
  value: z.string().trim().max(1024).default(''),
  districtCode: z.string().max(20).nullish(),
  point,
  ownerName,
  relation: z.string().trim().min(3, 'Jelaskan hubungannya minimal 3 karakter.').max(160),
  note: z.string().trim().max(1000).nullish(),
  sourceMessageId: z.uuid().nullish(),
  attachmentId: z.uuid().nullish(),
  /** Required on public-source rooms, where additions are published at once: the contributor vouches for them. */
  agreeAccountable: z.boolean().optional(),
}).strict();

type ReportRow = typeof reports.$inferSelect;
type ItemRow = typeof intelItems.$inferSelect;
const categoryLabel = (code: string) => categories.find(c => c.code === code)?.label ?? code;

export function createReportService(ctx: Context) {
  const { db } = ctx;

  async function findReport(code: string, tx: Tx | typeof db = db, lock = false) {
    const query = tx.select().from(reports).where(eq(reports.code, parse(codeSchema, code))).limit(1);
    const [row] = lock ? await query.for('update') : await query;
    return row;
  }

  async function visibleReport(code: string, actor: Actor | null) {
    const report = await findReport(code);
    if (!report) throw new AppError(404, 'REPORT_NOT_FOUND');
    if (report.status === 'PUBLISHED') return report;
    if (actor && (actor.staffRole || actor.id === report.authorId)) return report;
    throw new AppError(report.status === 'HIDDEN' ? 410 : 404, report.status === 'HIDDEN' ? 'REPORT_HIDDEN' : 'REPORT_NOT_FOUND');
  }

  type FileMeta = { id: string; name: string; mime: string; size: number };
  type Seen = { reports: number; loss: number };
  function itemView(item: ItemRow, persona: Map<string, import('../core/actor').Persona>, reveal: boolean,
    files = new Map<string, FileMeta>(), seen = new Map<string, Seen>()) {
    const place = district(item.districtCode);
    const hide = !reveal && maskedKinds.has(item.kind);
    const details = item.details && { ...item.details, ownerName: item.details.ownerName && (hide ? maskName(item.details.ownerName) : item.details.ownerName) };
    return {
      id: item.id, parentId: item.parentId, kind: item.kind, label: item.kind === 'REPORT' ? item.label : reveal ? item.label : mask(item.kind, item.identifier, item.label),
      provider: item.provider, providerLabel: providerLabel(item.kind, item.provider),
      district: place && { code: place.code, name: place.name, province: place.province },
      relation: item.relation, note: item.note, status: item.status,
      author: persona.get(item.authorId) ?? unknownPersona,
      createdAt: item.createdAt.toISOString(), decidedAt: item.decidedAt?.toISOString() ?? null, decisionNote: item.decisionNote,
      sourceMessageId: item.sourceMessageId, attachmentId: hide ? null : item.attachmentId,
      attachment: (!hide && item.attachmentId && files.get(item.attachmentId)) || null,
      point: item.lat !== null && item.lng !== null ? { lat: item.lat, lng: item.lng } : null,
      details: details || null,
      seenIn: item.identifier ? seen.get(item.kind + ':' + (item.provider ?? '') + ':' + item.identifier) ?? { reports: 0, loss: 0 } : null,
      hidden: !!item.hiddenAt, hiddenReason: item.hiddenAt ? item.hiddenReason : null,
    };
  }

  async function summaries(rows: ReportRow[]) {
    if (!rows.length) return [];
    const ids = rows.map(r => r.id);
    const [personas, counts, targets] = await Promise.all([
      ctx.actors.personas(rows.map(r => r.authorId)),
      db.select({ reportId: intelItems.reportId, items: sql<number>`count(*)::int`,
        proposals: sql<number>`count(*) filter (where ${intelItems.status} = 'PROPOSED')::int` })
        .from(intelItems).where(and(inArray(intelItems.reportId, ids), isNull(intelItems.hiddenAt))).groupBy(intelItems.reportId),
      db.select().from(intelItems).where(and(inArray(intelItems.reportId, ids), isNull(intelItems.hiddenAt),
        inArray(intelItems.kind, [...identifierKinds]), eq(intelItems.status, 'APPROVED'))).orderBy(asc(intelItems.createdAt)),
    ]);
    const messageCounts = await db.select({ reportId: messages.reportId, n: sql<number>`count(*)::int` }).from(messages)
      .where(and(inArray(messages.reportId, ids), isNull(messages.hiddenAt))).groupBy(messages.reportId);
    return rows.map(r => {
      const place = district(r.districtCode);
      const count = counts.find(c => c.reportId === r.id);
      return {
        code: r.code, title: r.title, category: r.category, categoryLabel: categoryLabel(r.category), status: r.status,
        createdAt: r.createdAt.toISOString(), district: place && { code: place.code, name: place.name },
        author: personas.get(r.authorId) ?? unknownPersona,
        counts: { intel: count?.items ?? 0, proposals: count?.proposals ?? 0, messages: messageCounts.find(m => m.reportId === r.id)?.n ?? 0 },
        // A public-source room lists only the numbers from the post; users' additions stay on the canvas.
        targets: targets.filter(t => t.reportId === r.id && (r.kind === 'REPORT' || t.authorId === r.authorId)).slice(0, 4).map(t => ({
          kind: t.kind, providerLabel: providerLabel(t.kind, t.provider), display: mask(t.kind, t.identifier, t.label),
        })),
      };
    });
  }

  async function insertItem(tx: Tx, values: typeof intelItems.$inferInsert) {
    const [row] = await tx.insert(intelItems).values(values).returning();
    return row;
  }

  return {
    findReport, visibleReport, summaries,

    async list(query: { cursor?: string; q?: string; category?: string; author?: string; page?: unknown; pageSize?: unknown }) {
      const p = paging(query);
      const filters = [eq(reports.status, 'PUBLISHED'), eq(reports.kind, 'REPORT')];
      if (query.category) filters.push(eq(reports.category, query.category));
      if (query.author) filters.push(eq(reports.authorId, query.author));
      if (query.q?.trim()) {
        const term = '%' + query.q.trim().slice(0, 80).replace(/[%_\\]/g, m => '\\' + m) + '%';
        filters.push(or(ilike(reports.title, term), ilike(reports.story, term), eq(reports.code, query.q.trim().toUpperCase()))!);
      }
      const [rows, [{ total }]] = await Promise.all([
        db.select().from(reports).where(and(...filters, p.cursor ? lt(reports.id, p.cursor) : undefined)).orderBy(desc(reports.id)).limit(p.pageSize + 1).offset(p.offset),
        db.select({ total: sql<number>`count(*)::int` }).from(reports).where(and(...filters)),
      ]);
      return paged(rows, p, total, await summaries(rows.slice(0, p.pageSize)));
    },

    async mine(actor: Actor, query: { status?: unknown; page?: unknown; pageSize?: unknown } = {}) {
      const p = paging({ page: query.page, pageSize: query.pageSize });
      const status = query.status ? parse(z.enum(['PUBLISHED', 'HIDDEN', 'WITHDRAWN']), query.status) : undefined;
      const where = and(eq(reports.authorId, actor.id), status ? eq(reports.status, status) : undefined);
      const [rows, [{ total }], [{ proposals }]] = await Promise.all([
        db.select().from(reports).where(where).orderBy(desc(reports.id)).limit(p.pageSize + 1).offset(p.offset),
        db.select({ total: sql<number>`count(*)::int` }).from(reports).where(where),
        // Pending proposals across every own report, so the banner does not depend on the page shown.
        db.select({ proposals: sql<number>`count(*)::int` }).from(intelItems).innerJoin(reports, eq(reports.id, intelItems.reportId))
          .where(and(eq(reports.authorId, actor.id), eq(intelItems.status, 'PROPOSED'), isNull(intelItems.hiddenAt))),
      ]);
      return { proposals, ...paged(rows, p, total, await summaries(rows.slice(0, p.pageSize))) };
    },

    async detail(code: string, actor: Actor | null) {
      const report = await visibleReport(code, actor);
      const staff = !!actor?.staffRole;
      const [items, evidence] = await Promise.all([
        db.select().from(intelItems).where(and(eq(intelItems.reportId, report.id), staff ? undefined : isNull(intelItems.hiddenAt)))
          .orderBy(asc(intelItems.createdAt)),
        db.select({ id: attachments.id, name: attachments.name, mime: attachments.mime, size: attachments.size, sha256: attachments.sha256 })
          .from(attachments).where(and(eq(attachments.reportId, report.id), eq(attachments.purpose, 'EVIDENCE'), eq(attachments.scanStatus, 'CLEAN')))
          .orderBy(asc(attachments.createdAt)),
      ]);
      const fileIds = items.flatMap(i => i.attachmentId ? [i.attachmentId] : []);
      const identifiers = [...new Set(items.flatMap(i => i.identifier ? [i.identifier] : []))];
      const [personas, [summary], files, others] = await Promise.all([
        ctx.actors.personas([report.authorId, ...items.map(i => i.authorId)]),
        summaries([report]),
        fileIds.length ? db.select({ id: attachments.id, name: attachments.name, mime: attachments.mime, size: attachments.size }).from(attachments)
          .where(and(inArray(attachments.id, fileIds), eq(attachments.scanStatus, 'CLEAN'))) : [],
        // The same identifier in other published reports: how often it was reported and the loss those reports declared.
        identifiers.length ? db.selectDistinct({ kind: intelItems.kind, provider: intelItems.provider, identifier: intelItems.identifier, reportId: intelItems.reportId, loss: reports.lossAmount })
          .from(intelItems).innerJoin(reports, eq(reports.id, intelItems.reportId))
          .where(and(inArray(intelItems.identifier, identifiers), ne(intelItems.reportId, report.id), eq(intelItems.status, 'APPROVED'),
            isNull(intelItems.hiddenAt), eq(reports.status, 'PUBLISHED'), eq(reports.kind, 'REPORT'))).limit(5000) : [],
      ]);
      const seen = new Map<string, Seen>();
      for (const row of others) {
        const key = row.kind + ':' + (row.provider ?? '') + ':' + row.identifier;
        const entry = seen.get(key) ?? { reports: 0, loss: 0 };
        seen.set(key, { reports: entry.reports + 1, loss: entry.loss + (row.loss ?? 0) });
      }
      const reveal = !!actor?.emailVerified;
      const isAuthor = actor?.id === report.authorId;
      const isSource = report.kind === 'PUBLIC_SOURCE';
      const [source] = isSource ? await db.select({ id: sourceCases.id, source: sourceCases.source, postedOn: sourceCases.postedOn, sourceUrl: sourceCases.sourceUrl })
        .from(sourceCases).where(eq(sourceCases.reportId, report.id)) : [];
      return {
        ...summary, kind: report.kind, id: report.id, story: report.story,
        // The post link stays with Super Admins on the page; verified members get it in the PDF export.
        publicSource: source ? { caseId: source.id, source: source.source, sourceLabel: sourceLabel(source.source), postedMonth: source.postedOn.slice(0, 7),
          sourceUrl: actor?.staffRole === 'SUPER_ADMIN' ? source.sourceUrl : null } : null, incidentDate: report.incidentDate, lossAmount: report.lossAmount,
        hiddenReason: report.status === 'HIDDEN' ? report.hiddenReason : null,
        agreementVersion: report.agreementVersion, updatedAt: report.updatedAt.toISOString(),
        evidence, intel: items.map(item => itemView(item, personas, reveal, new Map(files.map(f => [f.id, f])), seen)),
        viewer: actor ? {
          signedIn: true, level: actor.level, isAuthor, staff,
          canChat: actor.emailVerified && !actor.suspended && report.status === 'PUBLISHED',
          canPropose: actor.level === 'VERIFIED' && !actor.suspended && report.status === 'PUBLISHED',
          canDecide: (isAuthor && !isSource && !actor.suspended) || staff,
          canExport: actor.level === 'VERIFIED' || staff,
        } : { signedIn: false, level: 'GUEST', isAuthor: false, staff: false, canChat: false, canPropose: false, canDecide: false, canExport: false },
      };
    },

    async create(actorInput: Actor | null, body: unknown, key: string | undefined) {
      const actor = need(actorInput, 'verified');
      const idempotencyKey = parse(z.uuid({ message: 'Idempotency-Key wajib.' }), key);
      const input = parse(createReportInput, body);
      const [existing] = await db.select({ code: reports.code }).from(reports)
        .where(and(eq(reports.authorId, actor.id), eq(reports.idempotencyKey, idempotencyKey)));
      if (existing) return { code: existing.code, replayed: true };
      if (input.districtCode && !district(input.districtCode)) throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { districtCode: 'Wilayah tidak dikenal.' } });
      if (input.point && !input.districtCode) throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { districtCode: 'Pilih kota/kabupaten untuk titik ini.' } });
      const normalized = input.targets.map((t, index) => {
        try { const n = normalizeIdentifier(t.kind, t.provider, t.value); return { kind: t.kind, ...n, details: extras(t.kind, n, t.ownerName), attachmentId: t.attachmentId ?? null }; }
        catch (error) {
          if (error instanceof AppError && error.details?.fieldErrors) {
            const fields = error.details.fieldErrors as Record<string, string>;
            throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: Object.fromEntries(Object.entries(fields).map(([k, v]) => ['targets.' + index + '.' + k, v])) });
          }
          throw error;
        }
      });
      await ctx.limit('report', actor.id, 5, 86400);
      const code = await db.transaction(async tx => {
        const files = await tx.select().from(attachments).where(and(inArray(attachments.id, input.attachmentIds), eq(attachments.ownerId, actor.id),
          eq(attachments.purpose, 'EVIDENCE'), isNull(attachments.reportId))).for('update');
        if (files.length !== new Set(input.attachmentIds).size) throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { attachmentIds: 'Bukti tidak ditemukan atau sudah dipakai.' } });
        if (files.some(f => f.scanStatus !== 'CLEAN')) throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { attachmentIds: 'Tunggu sampai semua bukti selesai diperiksa.' } });
        // An image of the target itself (a QRIS photo), uploaded for the canvas rather than as general evidence.
        const targetFiles = normalized.flatMap(t => t.attachmentId ? [t.attachmentId] : []);
        if (targetFiles.length) {
          const own = await tx.select({ id: attachments.id }).from(attachments).where(and(inArray(attachments.id, targetFiles), eq(attachments.ownerId, actor.id),
            eq(attachments.purpose, 'INTEL'), eq(attachments.scanStatus, 'CLEAN'), isNull(attachments.reportId))).for('update');
          if (own.length !== new Set(targetFiles).size) throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { targets: 'Gambar tujuan belum selesai diperiksa atau tidak tersedia.' } });
        }
        let report: ReportRow | undefined;
        for (let attempt = 0; !report && attempt < 5; attempt++) {
          [report] = await tx.insert(reports).values({
            code: newCode(), authorId: actor.id, title: input.title, category: input.category, story: input.story,
            incidentDate: input.incidentDate ?? null, lossAmount: input.lossAmount ?? null, districtCode: input.districtCode ?? null,
            agreementVersion: AGREEMENT_VERSION, agreedAt: new Date(), idempotencyKey,
          }).onConflictDoNothing().returning();
          if (!report) {
            const [replay] = await tx.select({ code: reports.code }).from(reports).where(and(eq(reports.authorId, actor.id), eq(reports.idempotencyKey, idempotencyKey)));
            if (replay) return replay.code;
          }
        }
        if (!report) throw new AppError(503, 'REPORT_CODE_UNAVAILABLE');
        const now = new Date();
        const root = await insertItem(tx, { reportId: report.id, parentId: null, kind: 'REPORT', label: report.title, status: 'APPROVED', authorId: actor.id, decidedAt: now, decidedBy: actor.id });
        const seen = new Set<string>();
        for (const t of normalized) {
          const unique = t.kind + ':' + t.provider + ':' + t.identifier;
          if (seen.has(unique)) continue;
          seen.add(unique);
          await insertItem(tx, { reportId: report.id, parentId: root.id, kind: t.kind, label: t.label, provider: t.provider, identifier: t.identifier,
            details: t.details, attachmentId: t.attachmentId, relation: 'Tujuan pembayaran atau kontak pelaku', status: 'APPROVED', authorId: actor.id, decidedAt: now, decidedBy: actor.id });
        }
        if (input.districtCode) {
          await insertItem(tx, { reportId: report.id, parentId: root.id, kind: 'LOCATION', label: district(input.districtCode)!.name,
            districtCode: input.districtCode, lat: input.point ? round(input.point.lat) : null, lng: input.point ? round(input.point.lng) : null, relation: 'Lokasi kejadian', status: 'APPROVED', authorId: actor.id, decidedAt: now, decidedBy: actor.id });
        }
        await tx.update(attachments).set({ reportId: report.id }).where(inArray(attachments.id, [...input.attachmentIds, ...targetFiles]));
        await audit(tx, actor.id, 'REPORT_PUBLISHED', 'REPORT', report.id, null, { agreementVersion: AGREEMENT_VERSION });
        return report.code;
      });
      return { code, replayed: false };
    },

    async withdraw(actorInput: Actor | null, code: string, body: unknown) {
      const actor = need(actorInput, 'member');
      const { reason } = parse(z.object({ reason: z.string().trim().min(10, 'Alasan minimal 10 karakter.').max(1000) }).strict(), body);
      await db.transaction(async tx => {
        const report = await findReport(code, tx, true);
        if (!report || report.authorId !== actor.id) throw new AppError(404, 'REPORT_NOT_FOUND');
        if (report.status === 'WITHDRAWN') return;
        await tx.update(reports).set({ status: 'WITHDRAWN', updatedAt: new Date() }).where(eq(reports.id, report.id));
        await audit(tx, actor.id, 'REPORT_WITHDRAWN', 'REPORT', report.id, reason);
      });
      ctx.emit(code, 'report');
      return { withdrawn: true };
    },

    async propose(actorInput: Actor | null, code: string, body: unknown) {
      const actor = need(actorInput, 'verified');
      const input = parse(intelInput, body);
      const normalized = input.kind === 'LOCATION'
        ? (() => { const place = district(input.districtCode); if (!place) throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { districtCode: 'Pilih kota/kabupaten.' } }); return { provider: null, identifier: null, label: place.name }; })()
        : input.kind === 'EVIDENCE' && !input.value ? { provider: null, identifier: null, label: 'Bukti pendukung' }
          : normalizeIdentifier(input.kind, input.provider, input.value);
      if (input.kind === 'EVIDENCE' && !input.attachmentId) throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { attachmentId: 'Lampirkan berkas bukti.' } });
      await ctx.limit('intel', actor.id, 30, 3600);
      let isSource = false;
      const item = await db.transaction(async tx => {
        const report = await findReport(code, tx, true);
        if (!report || report.status !== 'PUBLISHED') throw new AppError(404, 'REPORT_NOT_FOUND');
        isSource = report.kind === 'PUBLIC_SOURCE';
        if (isSource && input.agreeAccountable !== true) {
          throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { agreeAccountable: 'Setujui bahwa informasi ini bisa kamu pertanggungjawabkan.' } });
        }
        const [parent] = await tx.select().from(intelItems).where(and(eq(intelItems.id, input.parentId), eq(intelItems.reportId, report.id)));
        if (!parent || parent.hiddenAt || parent.status === 'REJECTED') {
          throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { parentId: 'Informasi induk tidak tersedia.' } });
        }
        const [{ total }] = await tx.select({ total: sql<number>`count(*)::int` }).from(intelItems).where(eq(intelItems.reportId, report.id));
        if (total >= 300) throw new AppError(422, 'INTEL_LIMIT', { message: 'Canvas sudah mencapai batas 300 informasi.' });
        if (normalized.identifier) {
          const [duplicate] = await tx.select({ id: intelItems.id }).from(intelItems).where(and(eq(intelItems.reportId, report.id),
            eq(intelItems.kind, input.kind), normalized.provider ? eq(intelItems.provider, normalized.provider) : isNull(intelItems.provider),
            eq(intelItems.identifier, normalized.identifier), ne(intelItems.status, 'REJECTED'), isNull(intelItems.hiddenAt)));
          if (duplicate) throw new AppError(409, 'INTEL_DUPLICATE', { itemId: duplicate.id });
        }
        if (input.sourceMessageId) {
          const [source] = await tx.select({ id: messages.id }).from(messages).where(and(eq(messages.id, input.sourceMessageId), eq(messages.reportId, report.id), isNull(messages.hiddenAt)));
          if (!source) throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { sourceMessageId: 'Pesan sumber tidak tersedia.' } });
        }
        if (input.attachmentId) {
          const [file] = await tx.select().from(attachments).where(eq(attachments.id, input.attachmentId));
          const fromSource = file && input.sourceMessageId && (await tx.select({ id: messages.id }).from(messages)
            .where(and(eq(messages.id, input.sourceMessageId), eq(messages.attachmentId, file.id)))).length > 0;
          if (!file || file.scanStatus !== 'CLEAN' || (file.ownerId !== actor.id && !fromSource)) {
            throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { attachmentId: 'Lampiran tidak tersedia.' } });
          }
        }
        // Public-source rooms have no reporter to review additions, so they are published at once on the contributor's word.
        const owner = actor.id === report.authorId || !!actor.staffRole || isSource;
        const now = new Date();
        const row = await insertItem(tx, {
          reportId: report.id, parentId: parent.id, kind: input.kind, label: normalized.label, provider: normalized.provider,
          identifier: normalized.identifier, districtCode: input.kind === 'LOCATION' ? input.districtCode : null,
          lat: input.kind === 'LOCATION' && input.point ? round(input.point.lat) : null, lng: input.kind === 'LOCATION' && input.point ? round(input.point.lng) : null,
          details: extras(input.kind, normalized, input.ownerName),
          relation: input.relation, note: input.note || null, status: owner ? 'APPROVED' : 'PROPOSED', authorId: actor.id,
          sourceMessageId: input.sourceMessageId ?? null, attachmentId: input.attachmentId ?? null,
          decidedAt: owner ? now : null, decidedBy: owner ? actor.id : null,
        });
        if (!owner) await notify(tx, report.authorId, 'INTEL_PROPOSED', 'Usulan informasi baru',
          `${actor.alias} mengusulkan "${normalized.label.slice(0, 60)}" di laporan ${report.code}.`, report.code);
        await audit(tx, actor.id, 'INTEL_ADDED', 'INTEL', row.id, null, isSource ? { status: row.status, agreeAccountable: true, agreementVersion: AGREEMENT_VERSION } : { status: row.status });
        return row;
      });
      ctx.emit(code, 'intel');
      return { id: item.id, status: item.status };
    },

    async decide(actorInput: Actor | null, id: string, body: unknown) {
      const actor = need(actorInput, actorInput?.staffRole ? 'staff' : 'member');
      const input = parse(z.object({ decision: z.enum(['APPROVE', 'REJECT']), note: z.string().trim().max(500).nullish() }).strict(), body);
      const itemId = parse(z.uuid(), id);
      const code = await db.transaction(async tx => {
        const [item] = await tx.select().from(intelItems).where(eq(intelItems.id, itemId)).for('update');
        if (!item || item.kind === 'REPORT') throw new AppError(404, 'INTEL_NOT_FOUND');
        const [report] = await tx.select().from(reports).where(eq(reports.id, item.reportId));
        if (report.authorId !== actor.id && !actor.staffRole) throw new AppError(403, 'DECISION_FORBIDDEN');
        if (input.decision === 'REJECT' && !input.note) throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { note: 'Beri alasan penolakan.' } });
        const status = input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
        if (item.status === status) return report.code;
        if (status === 'REJECTED') {
          const [child] = await tx.select({ id: intelItems.id }).from(intelItems).where(and(eq(intelItems.parentId, item.id), ne(intelItems.status, 'REJECTED')));
          if (child) throw new AppError(409, 'INTEL_HAS_CHILDREN', { message: 'Tolak dulu informasi turunan dari informasi ini.' });
        }
        await tx.update(intelItems).set({ status, decidedAt: new Date(), decidedBy: actor.id, decisionNote: input.note || null }).where(eq(intelItems.id, item.id));
        if (item.authorId !== actor.id) {
          await notify(tx, item.authorId, status === 'APPROVED' ? 'INTEL_APPROVED' : 'INTEL_REJECTED',
            status === 'APPROVED' ? 'Usulan kamu disetujui' : 'Usulan kamu ditolak',
            `"${item.label.slice(0, 60)}" di laporan ${report.code}${input.note ? ': ' + input.note : '.'}`, report.code);
        }
        await audit(tx, actor.id, 'INTEL_' + status, 'INTEL', item.id, input.note);
        return report.code;
      });
      ctx.emit(code, 'intel');
      return { status: input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED' };
    },

    async retract(actorInput: Actor | null, id: string) {
      const actor = need(actorInput, 'member');
      const itemId = parse(z.uuid(), id);
      const code = await db.transaction(async tx => {
        const [item] = await tx.select().from(intelItems).where(eq(intelItems.id, itemId)).for('update');
        if (!item || item.authorId !== actor.id || item.kind === 'REPORT') throw new AppError(404, 'INTEL_NOT_FOUND');
        const [room] = await tx.select({ kind: reports.kind }).from(reports).where(eq(reports.id, item.reportId));
        // In a public-source room information goes live at once, so its author may still take it back.
        if (item.status !== 'PROPOSED' && !(room?.kind === 'PUBLIC_SOURCE' && item.status === 'APPROVED')) throw new AppError(409, 'INTEL_ALREADY_DECIDED');
        const [child] = await tx.select({ id: intelItems.id }).from(intelItems).where(eq(intelItems.parentId, item.id));
        if (child) throw new AppError(409, 'INTEL_HAS_CHILDREN', { message: 'Informasi ini sudah punya turunan.' });
        await tx.delete(intelItems).where(eq(intelItems.id, item.id));
        if (item.status === 'APPROVED') await audit(tx, actor.id, 'INTEL_RETRACTED', 'INTEL', item.id, null, { kind: item.kind, reportId: item.reportId });
        const [report] = await tx.select({ code: reports.code }).from(reports).where(eq(reports.id, item.reportId));
        return report.code;
      });
      ctx.emit(code, 'intel');
      return { removed: true };
    },
  };
}
export type ReportService = ReturnType<typeof createReportService>;
