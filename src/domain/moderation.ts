import { and, desc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { type Actor, need, unknownPersona } from '../core/actor';
import { AppError, parse } from '../core/errors';
import { paged, paging } from '../core/paging';
import { attachments, auditEvents, exportsTable, flags, intelItems, messages, notifications, reports, suspensions } from '../schema';
import { audit, notify, type Context, type Tx } from './context';
import type { ReportService } from './reports';

const targetTypes = ['REPORT', 'MESSAGE', 'INTEL'] as const;
type TargetType = typeof targetTypes[number];

export function createModeration(ctx: Context, reportService: ReportService) {
  const { db } = ctx;

  async function resolveTarget(tx: Tx | typeof db, type: TargetType, id: string) {
    if (type === 'REPORT') {
      const [row] = await tx.select().from(reports).where(eq(reports.id, id));
      // A public-source room is not a report: it is corrected or hidden through its case, never flagged as a report.
      return row && row.kind === 'REPORT' ? { reportId: row.id, code: row.code, roomKind: row.kind, authorId: row.authorId, hidden: row.status === 'HIDDEN', preview: row.title } : undefined;
    }
    if (type === 'MESSAGE') {
      const [row] = await tx.select({ m: messages, code: reports.code, roomKind: reports.kind }).from(messages).innerJoin(reports, eq(reports.id, messages.reportId)).where(eq(messages.id, id));
      return row && { reportId: row.m.reportId, code: row.code, roomKind: row.roomKind, authorId: row.m.authorId, hidden: !!row.m.hiddenAt, preview: row.m.body.slice(0, 280) || '(lampiran)' };
    }
    const [row] = await tx.select({ i: intelItems, code: reports.code, roomKind: reports.kind }).from(intelItems).innerJoin(reports, eq(reports.id, intelItems.reportId)).where(eq(intelItems.id, id));
    return row && row.i.kind !== 'REPORT' ? { reportId: row.i.reportId, code: row.code, roomKind: row.roomKind, authorId: row.i.authorId, hidden: !!row.i.hiddenAt, preview: row.i.label + (row.i.relation ? ' — ' + row.i.relation : '') } : undefined;
  }

  async function setHidden(tx: Tx, actor: Actor, type: TargetType, id: string, hidden: boolean, reason: string) {
    const target = await resolveTarget(tx, type, id);
    if (!target) throw new AppError(404, 'TARGET_NOT_FOUND');
    const now = new Date();
    if (type === 'REPORT') {
      const [row] = await tx.select({ status: reports.status }).from(reports).where(eq(reports.id, id));
      if (row.status === 'WITHDRAWN') throw new AppError(409, 'REPORT_WITHDRAWN');
      await tx.update(reports).set({ status: hidden ? 'HIDDEN' : 'PUBLISHED', hiddenReason: hidden ? reason : null, updatedAt: now }).where(eq(reports.id, id));
    } else if (type === 'MESSAGE') {
      await tx.update(messages).set({ hiddenAt: hidden ? now : null, hiddenReason: hidden ? reason : null }).where(eq(messages.id, id));
    } else {
      await tx.update(intelItems).set({ hiddenAt: hidden ? now : null, hiddenReason: hidden ? reason : null }).where(eq(intelItems.id, id));
      if (hidden) {
        // Hiding a piece of information hides its whole branch so no child floats without context.
        await tx.execute(sql`WITH RECURSIVE branch AS (SELECT id FROM intel_items WHERE parent_id = ${id}
          UNION ALL SELECT i.id FROM intel_items i JOIN branch b ON i.parent_id = b.id)
          UPDATE intel_items SET hidden_at = ${now}, hidden_reason = ${'Induk disembunyikan: ' + reason} WHERE id IN (SELECT id FROM branch) AND hidden_at IS NULL`);
      }
    }
    await audit(tx, actor.id, hidden ? 'CONTENT_HIDDEN' : 'CONTENT_RESTORED', type, id, reason);
    if (target.authorId !== actor.id) {
      await notify(tx, target.authorId, hidden ? 'CONTENT_HIDDEN' : 'CONTENT_RESTORED',
        hidden ? 'Kontenmu disembunyikan moderator' : 'Kontenmu dipulihkan moderator', `${target.preview.slice(0, 80)} — ${reason}`, target.code);
    }
    return target;
  }

  return {
    async flag(actorInput: Actor | null, body: unknown) {
      const actor = need(actorInput, 'member');
      const input = parse(z.object({
        kind: z.enum(['ABUSE', 'DISPUTE']), targetType: z.enum(targetTypes), targetId: z.uuid(),
        reason: z.string().trim().min(10, 'Jelaskan alasannya minimal 10 karakter.').max(2000),
      }).strict(), body);
      await ctx.limit('flag', actor.id, 20, 3600);
      const target = await resolveTarget(db, input.targetType, input.targetId);
      if (!target || target.hidden) throw new AppError(404, 'TARGET_NOT_FOUND');
      const [row] = await db.insert(flags).values({ kind: input.kind, targetType: input.targetType, targetId: input.targetId,
        reportId: target.reportId, reporterId: actor.id, reason: input.reason }).onConflictDoNothing().returning({ id: flags.id });
      return { id: row?.id ?? null, received: true };
    },

    async queue(actorInput: Actor | null, query: { status?: unknown; kind?: unknown; targetType?: unknown; cursor?: unknown; page?: unknown; pageSize?: unknown }) {
      need(actorInput, 'staff');
      const status = parse(z.enum(['OPEN', 'RESOLVED', 'DISMISSED']).default('OPEN'), query.status);
      const kind = query.kind ? parse(z.enum(['ABUSE', 'DISPUTE']), query.kind) : undefined;
      const targetType = query.targetType ? parse(z.enum(targetTypes), query.targetType) : undefined;
      const p = paging(query);
      const where = and(eq(flags.status, status), kind ? eq(flags.kind, kind) : undefined, targetType ? eq(flags.targetType, targetType) : undefined);
      const [rows, [{ total }]] = await Promise.all([
        db.select().from(flags).where(and(where, p.cursor ? lt(flags.id, p.cursor) : undefined)).orderBy(desc(flags.id)).limit(p.pageSize + 1).offset(p.offset),
        db.select({ total: sql<number>`count(*)::int` }).from(flags).where(where),
      ]);
      const items = await Promise.all(rows.slice(0, p.pageSize).map(async f => ({ flag: f, target: await resolveTarget(db, f.targetType, f.targetId) })));
      const personas = await ctx.actors.personas(items.flatMap(i => [i.flag.reporterId, i.target?.authorId].filter((x): x is string => !!x)));
      return paged(rows, p, total, items.map(({ flag, target }) => ({
        id: flag.id, kind: flag.kind, targetType: flag.targetType, targetId: flag.targetId, reason: flag.reason, status: flag.status,
        resolution: flag.resolution, createdAt: flag.createdAt.toISOString(), reporter: personas.get(flag.reporterId) ?? unknownPersona,
        target: target ? { code: target.code, roomKind: target.roomKind, preview: target.preview, hidden: target.hidden, author: personas.get(target.authorId) ?? unknownPersona } : null,
      })));
    },

    async resolve(actorInput: Actor | null, id: string, body: unknown) {
      const actor = need(actorInput, 'staff');
      const input = parse(z.object({ action: z.enum(['HIDE_TARGET', 'DISMISS']), note: z.string().trim().min(5, 'Catat alasan keputusan.').max(1000) }).strict(), body);
      const code = await db.transaction(async tx => {
        const [flag] = await tx.select().from(flags).where(eq(flags.id, parse(z.uuid(), id))).for('update');
        if (!flag) throw new AppError(404, 'FLAG_NOT_FOUND');
        if (flag.status !== 'OPEN') throw new AppError(409, 'FLAG_ALREADY_RESOLVED');
        const target = input.action === 'HIDE_TARGET' ? await setHidden(tx, actor, flag.targetType, flag.targetId, true, input.note)
          : await resolveTarget(tx, flag.targetType, flag.targetId);
        // Every open flag on the same target is settled by the same decision.
        await tx.update(flags).set({ status: input.action === 'HIDE_TARGET' ? 'RESOLVED' : 'DISMISSED', resolution: input.note, resolvedBy: actor.id, resolvedAt: new Date() })
          .where(and(eq(flags.targetType, flag.targetType), eq(flags.targetId, flag.targetId), eq(flags.status, 'OPEN')));
        await notify(tx, flag.reporterId, 'FLAG_DECIDED', 'Laporan kontenmu sudah ditinjau',
          input.action === 'HIDE_TARGET' ? 'Konten tersebut disembunyikan. Terima kasih.' : 'Moderator memutuskan konten tetap tayang: ' + input.note, target?.code);
        await audit(tx, actor.id, 'FLAG_' + input.action, 'FLAG', flag.id, input.note);
        return target?.code;
      });
      if (code) ctx.emit(code, 'report');
      return { resolved: true };
    },

    async moderate(actorInput: Actor | null, body: unknown) {
      const actor = need(actorInput, 'staff');
      const input = parse(z.object({ targetType: z.enum(targetTypes), targetId: z.uuid(), hidden: z.boolean(),
        reason: z.string().trim().min(5, 'Catat alasan.').max(1000) }).strict(), body);
      const target = await db.transaction(tx => setHidden(tx, actor, input.targetType, input.targetId, input.hidden, input.reason));
      ctx.emit(target.code, 'report');
      return { hidden: input.hidden };
    },

    async suspend(actorInput: Actor | null, publicId: string, body: unknown) {
      const actor = need(actorInput, 'staff');
      const input = parse(z.object({ lift: z.boolean().default(false), reason: z.string().trim().min(5, 'Catat alasan.').max(1000),
        days: z.number().int().min(1).max(3650).nullish() }).strict(), body);
      const user = await ctx.actors.userByPublicId(parse(z.uuid(), publicId));
      if (!user) throw new AppError(404, 'USER_NOT_FOUND');
      if (user.id === actor.id) throw new AppError(422, 'CANNOT_SUSPEND_SELF');
      await db.transaction(async tx => {
        if (input.lift) await tx.delete(suspensions).where(eq(suspensions.userId, user.id));
        else {
          const values = { reason: input.reason, until: input.days ? new Date(Date.now() + input.days * 86400_000) : null, actorId: actor.id, createdAt: new Date() };
          await tx.insert(suspensions).values({ userId: user.id, ...values }).onConflictDoUpdate({ target: suspensions.userId, set: values });
        }
        await notify(tx, user.id, input.lift ? 'SUSPENSION_LIFTED' : 'SUSPENDED', input.lift ? 'Pembatasan akun dicabut' : 'Akunmu dibatasi',
          input.lift ? 'Kamu dapat berkontribusi kembali.' : input.reason);
        await audit(tx, actor.id, input.lift ? 'USER_UNSUSPENDED' : 'USER_SUSPENDED', 'USER', user.publicId, input.reason, { days: input.days ?? null });
      });
      return { suspended: !input.lift };
    },

    async summary(actorInput: Actor | null) {
      need(actorInput, 'staff');
      const [row] = await db.select({
        openFlags: sql<number>`(select count(*) from flags where status = 'OPEN')::int`,
        disputes: sql<number>`(select count(*) from flags where status = 'OPEN' and kind = 'DISPUTE')::int`,
        reportsToday: sql<number>`(select count(*) from reports where kind = 'REPORT' and created_at > now() - interval '1 day')::int`,
        hiddenReports: sql<number>`(select count(*) from reports where kind = 'REPORT' and status = 'HIDDEN')::int`,
        pendingScans: sql<number>`(select count(*) from attachments where scan_status = 'PENDING')::int`,
        suspended: sql<number>`(select count(*) from suspensions where until is null or until > now())::int`,
        sourceCorrections: sql<number>`(select count(*) from source_corrections where status = 'OPEN')::int`,
      }).from(sql`(select 1) as one`);
      const recent = await db.select().from(auditEvents).orderBy(desc(auditEvents.id)).limit(15);
      const personas = await ctx.actors.personas(recent.map(r => r.actorId));
      return { ...row, audit: recent.map(r => ({ id: r.id, action: r.action, targetType: r.targetType, targetId: r.targetId, reason: r.reason,
        createdAt: r.createdAt.toISOString(), actor: personas.get(r.actorId) ?? unknownPersona })) };
    },

    async notifications(actorInput: Actor | null, query: { unread?: unknown; page?: unknown; pageSize?: unknown } = {}) {
      const actor = need(actorInput, 'member');
      const p = paging({ page: query.page, pageSize: query.pageSize });
      const mine = eq(notifications.userId, actor.id);
      const where = query.unread === 'true' ? and(mine, isNull(notifications.readAt)) : mine;
      const [rows, [{ total }], [{ unread }]] = await Promise.all([
        db.select().from(notifications).where(where).orderBy(desc(notifications.id)).limit(p.pageSize + 1).offset(p.offset),
        db.select({ total: sql<number>`count(*)::int` }).from(notifications).where(where),
        db.select({ unread: sql<number>`count(*)::int` }).from(notifications).where(and(mine, isNull(notifications.readAt))),
      ]);
      return { unread, ...paged(rows, p, total, rows.slice(0, p.pageSize).map(r => ({ id: r.id, type: r.type, title: r.title, body: r.body, reportCode: r.reportCode, read: !!r.readAt, createdAt: r.createdAt.toISOString() }))) };
    },

    async markRead(actorInput: Actor | null, body: unknown) {
      const actor = need(actorInput, 'member');
      const input = parse(z.object({ ids: z.array(z.uuid()).max(100).optional(), all: z.boolean().optional() }).strict(), body);
      await db.update(notifications).set({ readAt: new Date() }).where(and(eq(notifications.userId, actor.id), isNull(notifications.readAt),
        input.all ? undefined : inArray(notifications.id, input.ids?.length ? input.ids : ['00000000-0000-0000-0000-000000000000'])));
      return { ok: true };
    },

    async requestExport(actorInput: Actor | null, code: string) {
      const actor = need(actorInput, actorInput?.staffRole ? 'staff' : 'verified');
      const report = await reportService.visibleReport(code, actor);
      const [recent] = await db.select().from(exportsTable).where(and(eq(exportsTable.reportId, report.id), eq(exportsTable.requesterId, actor.id),
        or(eq(exportsTable.status, 'PENDING'), and(eq(exportsTable.status, 'READY'), gt(exportsTable.createdAt, new Date(Date.now() - 5 * 60_000))))))
        .orderBy(desc(exportsTable.id)).limit(1);
      if (recent) return { id: recent.id, status: recent.status };
      await ctx.limit('export', actor.id, 10, 3600);
      const [row] = await db.insert(exportsTable).values({ reportId: report.id, requesterId: actor.id }).returning();
      await audit(db, actor.id, 'EXPORT_REQUESTED', 'REPORT', report.id);
      return { id: row.id, status: row.status };
    },

    async exportStatus(actorInput: Actor | null, id: string) {
      const actor = need(actorInput, 'member');
      const [row] = await db.select().from(exportsTable).where(and(eq(exportsTable.id, parse(z.uuid(), id)), eq(exportsTable.requesterId, actor.id)));
      if (!row) throw new AppError(404, 'EXPORT_NOT_FOUND');
      const expired = !!row.expiresAt && row.expiresAt < new Date();
      return { id: row.id, status: expired ? 'EXPIRED' : row.status, createdAt: row.createdAt.toISOString(), expiresAt: row.expiresAt?.toISOString() ?? null };
    },

    async exportFile(actorInput: Actor | null, id: string) {
      const actor = need(actorInput, 'member');
      const [row] = await db.select({ e: exportsTable, code: reports.code }).from(exportsTable).innerJoin(reports, eq(reports.id, exportsTable.reportId))
        .where(and(eq(exportsTable.id, parse(z.uuid(), id)), eq(exportsTable.requesterId, actor.id)));
      if (!row || row.e.status !== 'READY' || !row.e.storageKey || (row.e.expiresAt && row.e.expiresAt < new Date())) throw new AppError(404, 'EXPORT_NOT_FOUND');
      await audit(db, actor.id, 'EXPORT_DOWNLOADED', 'EXPORT', row.e.id);
      return { bytes: await ctx.storage.get(row.e.storageKey), name: `scamtracker-${row.code}.pdf` };
    },

    async pendingScans() {
      const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(attachments).where(eq(attachments.scanStatus, 'PENDING'));
      return row.n;
    },
  };
}
