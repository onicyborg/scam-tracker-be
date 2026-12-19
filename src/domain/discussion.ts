import { and, asc, desc, eq, gt, inArray, isNull, lt } from 'drizzle-orm';
import { z } from 'zod';
import { type Actor, need, unknownPersona } from '../core/actor';
import { AppError, parse } from '../core/errors';
import { attachments, intelItems, messages, reports } from '../schema';
import { notify, type Context } from './context';
import type { ReportService } from './reports';

const evidenceTypes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
export const videoTypes = ['video/mp4', 'video/webm', 'video/quicktime'];
const officeTypes = ['application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'];
/** Every type the raw body parser accepts; which ones a purpose may use is checked in upload(). */
export const uploadTypes = [...evidenceTypes, ...videoTypes, ...officeTypes];
const fileLimit = 8 * 1024 * 1024;
const videoLimit = 20 * 1024 * 1024;
export const uploadLimit = videoLimit;

const messageInput = z.object({
  body: z.string().trim().max(4000, 'Pesan maksimal 4000 karakter.').default(''),
  replyToId: z.uuid().nullish(),
  attachmentId: z.uuid().nullish(),
  clientKey: z.uuid(),
}).strict();

export function createDiscussion(ctx: Context, reportService: ReportService) {
  const { db } = ctx;

  async function views(rows: (typeof messages.$inferSelect)[], actor: Actor | null) {
    const replyIds = rows.map(r => r.replyToId).filter((id): id is string => !!id);
    const replies = replyIds.length ? await db.select().from(messages).where(inArray(messages.id, replyIds)) : [];
    const fileIds = rows.map(r => r.attachmentId).filter((id): id is string => !!id);
    const files = fileIds.length ? await db.select({ id: attachments.id, name: attachments.name, mime: attachments.mime, size: attachments.size })
      .from(attachments).where(and(inArray(attachments.id, fileIds), eq(attachments.scanStatus, 'CLEAN'))) : [];
    const personas = await ctx.actors.personas([...rows, ...replies].map(r => r.authorId));
    const staff = !!actor?.staffRole;
    return rows.map(row => {
      const hidden = !!row.hiddenAt;
      const reply = replies.find(r => r.id === row.replyToId);
      return {
        id: row.id, createdAt: row.createdAt.toISOString(), author: personas.get(row.authorId) ?? unknownPersona,
        mine: actor?.id === row.authorId, hidden, hiddenReason: hidden ? row.hiddenReason : null,
        body: hidden && !staff ? '' : row.body,
        attachment: hidden && !staff ? null : files.find(f => f.id === row.attachmentId) ?? null,
        replyTo: reply ? {
          id: reply.id, alias: (personas.get(reply.authorId) ?? unknownPersona).alias, hidden: !!reply.hiddenAt,
          excerpt: reply.hiddenAt ? '' : reply.body.slice(0, 160),
        } : null,
      };
    });
  }

  return {
    async list(code: string, actor: Actor | null, query: { before?: string; after?: string }) {
      const report = await reportService.visibleReport(code, actor);
      const before = query.before ? parse(z.uuid(), query.before) : undefined;
      const after = query.after ? parse(z.uuid(), query.after) : undefined;
      const rows = await db.select().from(messages).where(and(eq(messages.reportId, report.id),
        before ? lt(messages.id, before) : undefined, after ? gt(messages.id, after) : undefined))
        .orderBy(after ? asc(messages.id) : desc(messages.id)).limit(41);
      const page = rows.slice(0, 40);
      const ordered = after ? page : page.reverse();
      return { items: await views(ordered, actor), hasMore: rows.length > 40 };
    },

    async message(id: string, actor: Actor | null) {
      const [row] = await db.select({ message: messages, code: reports.code, status: reports.status }).from(messages)
        .innerJoin(reports, eq(reports.id, messages.reportId)).where(eq(messages.id, parse(z.uuid(), id)));
      if (!row || (row.status !== 'PUBLISHED' && !actor?.staffRole)) throw new AppError(404, 'MESSAGE_NOT_FOUND');
      const [view] = await views([row.message], actor);
      return { ...view, reportCode: row.code };
    },

    async send(actorInput: Actor | null, code: string, body: unknown) {
      const actor = need(actorInput, 'member');
      const input = parse(messageInput, body);
      if (!input.body && !input.attachmentId) throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { body: 'Tulis pesan atau lampirkan berkas.' } });
      const [replayed] = await db.select().from(messages).where(and(eq(messages.authorId, actor.id), eq(messages.clientKey, input.clientKey)));
      if (replayed) return (await views([replayed], actor))[0];
      await ctx.limit('message', actor.id, 20, 60);
      const row = await db.transaction(async tx => {
        const report = await reportService.findReport(code, tx);
        if (!report || report.status !== 'PUBLISHED') throw new AppError(404, 'REPORT_NOT_FOUND');
        let replyAuthor: string | undefined;
        if (input.replyToId) {
          const [reply] = await tx.select().from(messages).where(and(eq(messages.id, input.replyToId), eq(messages.reportId, report.id)));
          if (!reply) throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { replyToId: 'Pesan yang dibalas tidak ditemukan.' } });
          replyAuthor = reply.authorId;
        }
        if (input.attachmentId) {
          const [file] = await tx.select().from(attachments).where(and(eq(attachments.id, input.attachmentId), eq(attachments.ownerId, actor.id),
            eq(attachments.purpose, 'CHAT'))).for('update');
          if (!file || file.scanStatus !== 'CLEAN') throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { attachmentId: 'Lampiran belum siap.' } });
          const [used] = await tx.select({ id: messages.id }).from(messages).where(eq(messages.attachmentId, file.id));
          if (used) throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { attachmentId: 'Lampiran sudah dipakai.' } });
          await tx.update(attachments).set({ reportId: report.id }).where(eq(attachments.id, file.id));
        }
        const [inserted] = await tx.insert(messages).values({
          reportId: report.id, authorId: actor.id, body: input.body, replyToId: input.replyToId ?? null,
          attachmentId: input.attachmentId ?? null, clientKey: input.clientKey,
        }).onConflictDoNothing().returning();
        if (!inserted) {
          const [existing] = await tx.select().from(messages).where(and(eq(messages.authorId, actor.id), eq(messages.clientKey, input.clientKey)));
          return existing;
        }
        if (replyAuthor && replyAuthor !== actor.id) {
          await notify(tx, replyAuthor, 'MESSAGE_REPLY', 'Pesanmu dibalas', `${actor.alias} membalas pesanmu di laporan ${report.code}.`, report.code);
        } else if (report.authorId !== actor.id && report.kind === 'REPORT') {
          await notify(tx, report.authorId, 'MESSAGE_NEW', 'Diskusi baru di laporanmu', `${actor.alias} menulis di laporan ${report.code}.`, report.code);
        }
        return inserted;
      });
      ctx.emit(code, 'messages');
      return (await views([row], actor))[0];
    },

    async upload(actorInput: Actor | null, purposeInput: unknown, nameInput: unknown, mime: string, bytes: unknown) {
      const actor = need(actorInput, 'member');
      const purpose = parse(z.enum(['EVIDENCE', 'CHAT', 'INTEL', 'SOURCE']), purposeInput);
      if (purpose === 'SOURCE') need(actor, 'super');
      else if (purpose !== 'CHAT') need(actor, 'verified');
      if (!Buffer.isBuffer(bytes) || !bytes.length) throw new AppError(422, 'UPLOAD_EMPTY');
      // Chat accepts video and Office documents too; evidence and canvas files stay images and PDF.
      if (!(purpose === 'CHAT' ? uploadTypes : evidenceTypes).includes(mime)) throw new AppError(415, 'UPLOAD_TYPE_UNSUPPORTED');
      if (bytes.length > (videoTypes.includes(mime) ? videoLimit : fileLimit)) throw new AppError(413, 'PAYLOAD_TOO_LARGE');
      const name = (typeof nameInput === 'string' ? nameInput : 'berkas').replace(/[^\p{L}\p{N} ._()-]/gu, '').trim().slice(0, 100) || 'berkas';
      await ctx.limit('upload', actor.id, 30, 3600);
      const [row] = await db.insert(attachments).values({ ownerId: actor.id, purpose, storageKey: 'pending', mime, name, size: bytes.length }).returning();
      const storageKey = 'quarantine/' + row.id;
      await ctx.storage.put(storageKey, bytes, mime);
      await db.update(attachments).set({ storageKey }).where(eq(attachments.id, row.id));
      return { id: row.id, name, mime, size: bytes.length, status: 'PENDING' as const };
    },

    async uploadStatus(actorInput: Actor | null, id: string) {
      const actor = need(actorInput, 'member');
      const [row] = await db.select().from(attachments).where(and(eq(attachments.id, parse(z.uuid(), id)), eq(attachments.ownerId, actor.id)));
      if (!row) throw new AppError(404, 'UPLOAD_NOT_FOUND');
      return { id: row.id, name: row.name, mime: row.mime, size: row.size, status: row.scanStatus, note: row.scanNote, sha256: row.sha256 };
    },

    /** Resolves whether the viewer may open a file. Files are always streamed through the API. */
    async file(actor: Actor | null, id: string) {
      const [row] = await db.select().from(attachments).where(eq(attachments.id, parse(z.uuid(), id)));
      if (!row || row.scanStatus !== 'CLEAN') throw new AppError(404, 'FILE_NOT_FOUND');
      // Public-source evidence (screenshots of other people's posts) is never public, not even to moderators.
      if (row.purpose === 'SOURCE' && actor?.staffRole !== 'SUPER_ADMIN') throw new AppError(404, 'FILE_NOT_FOUND');
      let allowed = actor?.id === row.ownerId || !!actor?.staffRole;
      if (!allowed && row.reportId) {
        const [report] = await db.select({ status: reports.status }).from(reports).where(eq(reports.id, row.reportId));
        if (report?.status === 'PUBLISHED') {
          if (row.purpose === 'EVIDENCE') allowed = true;
          else {
            const [message] = await db.select({ id: messages.id }).from(messages).where(and(eq(messages.attachmentId, row.id), isNull(messages.hiddenAt)));
            const [item] = message ? [] : await db.select({ id: intelItems.id }).from(intelItems).where(and(eq(intelItems.attachmentId, row.id), isNull(intelItems.hiddenAt)));
            allowed = !!message || !!item;
          }
        }
      }
      if (!allowed && row.purpose === 'INTEL') {
        const [item] = await db.select({ id: intelItems.id }).from(intelItems).innerJoin(reports, eq(reports.id, intelItems.reportId))
          .where(and(eq(intelItems.attachmentId, row.id), isNull(intelItems.hiddenAt), eq(reports.status, 'PUBLISHED')));
        allowed = !!item;
      }
      if (!allowed) throw new AppError(404, 'FILE_NOT_FOUND');
      const { storage } = ctx;
      return {
        id: row.id, mime: row.mime, name: row.name, size: row.size, sha256: row.sha256,
        /** Full file, or the small preview made at scan time (older images without one fall back to the full file). */
        read: (thumb = false) => thumb ? storage.get('thumbs/' + row.id).catch(() => storage.get(row.storageKey)) : storage.get(row.storageKey),
        range: (start: number, end: number) => storage.range(row.storageKey, start, end),
      };
    },
  };
}
