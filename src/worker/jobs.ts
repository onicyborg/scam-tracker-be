import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import sharp from 'sharp';
import type { Persona } from '../core/actor';
import type { Context } from '../domain/context';
import { notify } from '../domain/context';
import { categories, district, intelKinds, providerLabel, sourceLabel } from '../domain/reference';
import { attachments, exportsTable, intelItems, reports, sourceCases } from '../schema';
import { renderReportPdf } from './export-pdf';
import { magicType, safeImage, stripVideoMetadata, thumbnail } from './files';

export type Scanner = (bytes: Buffer) => Promise<boolean>;
type Log = { info(data: object, message: string): void; error(data: object, message: string): void };
const maxAttempts = 5;

export function createJobs(ctx: Context, scan: Scanner, appOrigin: string, log: Log) {
  const { db, storage } = ctx;

  /** Claims one pending upload with SKIP LOCKED so several workers never process the same file. */
  async function scanNext() {
    const claimed = await db.execute<{ id: string }>(sql`UPDATE attachments SET attempts = attempts + 1 WHERE id = (
      SELECT id FROM attachments WHERE scan_status = 'PENDING' AND storage_key <> 'pending' AND attempts < ${maxAttempts}
        AND (attempts = 0 OR created_at < now() - (attempts * interval '20 seconds'))
      ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING id`);
    const id = claimed.rows[0]?.id;
    if (!id) return false;
    const [file] = await db.select().from(attachments).where(eq(attachments.id, id));
    const reject = async (note: string) => {
      await db.update(attachments).set({ scanStatus: 'REJECTED', scanNote: note, scannedAt: new Date() }).where(eq(attachments.id, id));
      await storage.remove(file.storageKey).catch(() => undefined);
      log.info({ attachmentId: id, note }, 'upload rejected');
    };
    try {
      const bytes = await storage.get(file.storageKey);
      if (bytes.length !== file.size) return await reject('Ukuran berkas tidak cocok.'), true;
      if (magicType(bytes) !== file.mime) return await reject('Isi berkas tidak sesuai jenisnya.'), true;
      if (!await scan(bytes)) return await reject('Berkas terdeteksi berbahaya.'), true;
      let output = bytes;
      let mime = file.mime;
      if (mime.startsWith('image/')) {
        try { output = await safeImage(bytes); mime = 'image/webp'; }
        catch { return await reject('Gambar tidak dapat dibaca.'), true; }
        await storage.put('thumbs/' + id, await thumbnail(output), mime);
      } else if (mime === 'video/mp4' || mime === 'video/quicktime') {
        try { output = stripVideoMetadata(bytes); }
        catch { return await reject('Video tidak dapat dibaca.'), true; }
      }
      const key = 'files/' + id;
      await storage.put(key, output, mime);
      const name = mime === 'image/webp' ? file.name.replace(/\.(jpe?g|png|webp)$/i, '') + '.webp' : file.name;
      await db.update(attachments).set({ scanStatus: 'CLEAN', storageKey: key, mime, name, size: output.length, scanNote: null,
        sha256: createHash('sha256').update(output).digest('hex'), scannedAt: new Date() }).where(eq(attachments.id, id));
      await storage.remove(file.storageKey).catch(() => undefined);
    } catch (error) {
      log.error({ attachmentId: id, message: String((error as Error)?.message ?? '').slice(0, 120) }, 'scan attempt failed');
      if (file.attempts + 1 >= maxAttempts) await reject('Pemeriksaan keamanan gagal. Unggah ulang berkas.');
    }
    return true;
  }

  async function exportNext() {
    const claimed = await db.execute<{ id: string }>(sql`UPDATE exports SET attempts = attempts + 1 WHERE id = (
      SELECT id FROM exports WHERE status = 'PENDING' AND attempts < 3 ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING id`);
    const id = claimed.rows[0]?.id;
    if (!id) return false;
    const [job] = await db.select().from(exportsTable).where(eq(exportsTable.id, id));
    try {
      const [report] = await db.select().from(reports).where(eq(reports.id, job.reportId));
      const items = await db.select().from(intelItems).where(and(eq(intelItems.reportId, report.id), isNull(intelItems.hiddenAt),
        sql`${intelItems.status} IN ('APPROVED', 'PROPOSED')`)).orderBy(asc(intelItems.createdAt));
      // A public-source room exports its case's post link and evidence (screenshots of the post), which the page keeps to Super Admins.
      const [source] = report.kind === 'PUBLIC_SOURCE' ? await db.select().from(sourceCases).where(eq(sourceCases.reportId, report.id)) : [];
      const evidence = source
        ? (await db.select().from(attachments).where(and(inArray(attachments.id, source.evidenceIds), eq(attachments.scanStatus, 'CLEAN'))))
          .sort((a, b) => source.evidenceIds.indexOf(a.id) - source.evidenceIds.indexOf(b.id))
        : await db.select().from(attachments).where(and(eq(attachments.reportId, report.id), eq(attachments.purpose, 'EVIDENCE'),
          eq(attachments.scanStatus, 'CLEAN'))).orderBy(asc(attachments.createdAt));
      const linkedIds = items.flatMap(i => i.attachmentId ? [i.attachmentId] : []);
      const linked = linkedIds.length ? await db.select().from(attachments).where(and(inArray(attachments.id, linkedIds), eq(attachments.scanStatus, 'CLEAN'))) : [];
      // pdfkit reads only JPEG and PNG; stored images are WebP, so each picture is re-encoded once, size-capped. At most 24 pictures.
      let budget = 24;
      const picture = async (file: typeof attachments.$inferSelect | undefined) => {
        if (!file?.storageKey || !file.mime.startsWith('image/') || budget <= 0) return null;
        budget--;
        try {
          return await sharp(await storage.get(file.storageKey)).rotate().resize({ width: 1100, height: 1100, fit: 'inside', withoutEnlargement: true })
            .flatten({ background: '#ffffff' }).jpeg({ quality: 78 }).toBuffer();
        } catch { return null; }
      };
      const itemImages = new Map<string, Buffer | null>();
      for (const item of items) if (item.attachmentId) itemImages.set(item.id, await picture(linked.find(f => f.id === item.attachmentId)));
      const evidenceImages: (Buffer | null)[] = [];
      for (const file of evidence) evidenceImages.push(await picture(file));
      const personas = await ctx.actors.personas([report.authorId, job.requesterId, ...items.map(i => i.authorId)]);
      const alias = (userId: string) => '@' + ((personas.get(userId) as Persona | undefined)?.alias ?? 'akun-dihapus');
      const now = new Date();
      const pdf = await renderReportPdf({
        code: report.code, title: report.title, story: report.story, category: categories.find(c => c.code === report.category)?.label ?? report.category,
        incidentDate: report.incidentDate, lossAmount: report.lossAmount, district: district(report.districtCode)?.name ?? null,
        author: alias(report.authorId), publishedAt: report.createdAt, generatedAt: now, requester: alias(job.requesterId),
        url: appOrigin + (source ? '/sumber/' : '/laporan/') + report.code,
        source: source ? { label: sourceLabel(source.source).replace(/^./, c => c.toUpperCase()), postedMonth: source.postedOn.slice(0, 7), url: source.sourceUrl } : null,
        items: items.map(i => ({
          id: i.id, parentId: i.parentId, kind: i.kind, kindLabel: intelKinds.find(k => k.code === i.kind)?.label ?? 'Laporan', label: i.label,
          provider: providerLabel(i.kind, i.provider), relation: i.relation, note: i.note, status: i.status, author: alias(i.authorId),
          createdAt: i.createdAt, decidedAt: i.decidedAt, details: i.details, point: i.lat !== null && i.lng !== null ? { lat: i.lat, lng: i.lng } : null,
          image: itemImages.get(i.id) ?? null,
        })),
        evidence: evidence.map((e, n) => ({ name: e.name, sha256: e.sha256, size: e.size, mime: e.mime, image: evidenceImages[n] })),
      });
      const key = 'exports/' + id + '.pdf';
      await storage.put(key, pdf, 'application/pdf');
      await db.update(exportsTable).set({ status: 'READY', storageKey: key, finishedAt: now, expiresAt: new Date(now.getTime() + 86400_000) })
        .where(eq(exportsTable.id, id));
      await notify(db, job.requesterId, 'EXPORT_READY', 'Dokumen PDF siap diunduh',
        `Dokumen ${source ? 'info sumber publik' : 'laporan'} ${report.code} tersedia selama 24 jam.`, report.code);
    } catch (error) {
      log.error({ exportId: id, message: String((error as Error)?.message ?? '').slice(0, 120) }, 'export attempt failed');
      if (job.attempts + 1 >= 3) await db.update(exportsTable).set({ status: 'FAILED', finishedAt: new Date() }).where(eq(exportsTable.id, id));
    }
    return true;
  }

  /** Removes uploads never attached to anything and exports past their download window. */
  async function cleanup() {
    const stale = new Date(Date.now() - 2 * 86400_000);
    const orphans = await db.select({ id: attachments.id, key: attachments.storageKey }).from(attachments).where(and(isNull(attachments.reportId),
      lt(attachments.createdAt, stale), sql`NOT EXISTS (SELECT 1 FROM intel_items i WHERE i.attachment_id = ${attachments.id})`,
      sql`NOT EXISTS (SELECT 1 FROM messages m WHERE m.attachment_id = ${attachments.id})`,
      sql`NOT EXISTS (SELECT 1 FROM source_cases s WHERE ${attachments.id} = ANY(s.evidence_ids))`)).limit(100);
    for (const file of orphans) {
      if (file.key !== 'pending') await storage.remove(file.key).catch(() => undefined);
      await storage.remove('thumbs/' + file.id).catch(() => undefined);
      await db.delete(attachments).where(eq(attachments.id, file.id));
    }
    const expired = await db.select().from(exportsTable).where(and(eq(exportsTable.status, 'READY'), lt(exportsTable.expiresAt, new Date()))).limit(100);
    for (const job of expired) {
      if (job.storageKey) await storage.remove(job.storageKey).catch(() => undefined);
      await db.update(exportsTable).set({ storageKey: null }).where(eq(exportsTable.id, job.id));
    }
    return orphans.length + expired.length;
  }

  /** Runs every pending job once; used by the worker loop and by tests. */
  async function drain(limit = 50) {
    let done = 0;
    while (done < limit && (await scanNext() || await exportNext())) done++;
    return done;
  }

  return { scanNext, exportNext, cleanup, drain };
}
