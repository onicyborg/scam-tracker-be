import { and, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { MAX_QRIS_BYTES, parseQris } from '../../contracts/qris-v1';
import { unknownPersona } from '../core/actor';
import { AppError, parse } from '../core/errors';
import { intelItems, messages, reports } from '../schema';
import type { Context } from './context';
import { district, districts, mask, normalizeIdentifier, providerLabel } from './reference';
import type { ReportService } from './reports';
import type { createSources } from './sources';

const checkInput = z.discriminatedUnion('type', [
  z.object({ type: z.literal('BANK'), provider: z.string().max(40), value: z.string().max(40) }).strict(),
  z.object({ type: z.literal('WALLET'), provider: z.string().max(40), value: z.string().max(40) }).strict(),
  z.object({ type: z.literal('PHONE'), value: z.string().max(40) }).strict(),
  z.object({ type: z.literal('QRIS'), payload: z.string().min(1).max(MAX_QRIS_BYTES) }).strict(),
]);

export function createDiscovery(ctx: Context, reportService: ReportService, sources: ReturnType<typeof createSources>) {
  const { db } = ctx;
  return {
    async check(body: unknown) {
      const input = checkInput.safeParse(body);
      if (!input.success) throw new AppError(422, 'INVALID_INPUT');
      let normalized;
      if (input.data.type === 'QRIS') {
        const parsed = parseQris(input.data.payload);
        if (parsed.status !== 'VALID') throw new AppError(422, parsed.status === 'INVALID_INPUT' ? 'INVALID_INPUT' : parsed.status);
        normalized = { provider: null, identifier: parsed.nmid, label: 'QRIS ' + parsed.nmid };
      } else {
        try { normalized = normalizeIdentifier(input.data.type, 'provider' in input.data ? input.data.provider : null, input.data.value); }
        catch { throw new AppError(422, 'INVALID_INPUT'); }
      }
      const kind = input.data.type;
      const rows = await db.select({ item: intelItems, report: reports }).from(intelItems)
        .innerJoin(reports, eq(reports.id, intelItems.reportId))
        .where(and(eq(intelItems.kind, kind), normalized.provider ? eq(intelItems.provider, normalized.provider) : isNull(intelItems.provider),
          eq(intelItems.identifier, normalized.identifier!), isNull(intelItems.hiddenAt),
          inArray(intelItems.status, ['APPROVED', 'PROPOSED']), eq(reports.status, 'PUBLISHED'), eq(reports.kind, 'REPORT')))
        .orderBy(desc(reports.id)).limit(50);
      const byReport = new Map<string, typeof rows>();
      for (const row of rows) byReport.set(row.report.id, [...(byReport.get(row.report.id) ?? []), row]);
      const groups = [...byReport.values()].slice(0, 20);
      const summaries = await reportService.summaries(groups.map(list => list[0].report));
      const matches = summaries.map((summary, index) => {
        const list = groups[index];
        const approved = list.find(r => r.item.status === 'APPROVED');
        const best = approved ?? list[0];
        return { report: summary, match: { itemId: best.item.id, status: best.item.status, relation: best.item.relation, isPrimaryTarget: !!approved && best.item.relation === 'Tujuan pembayaran atau kontak pelaku' } };
      });
      const approvedReports = matches.filter(m => m.match.status === 'APPROVED').length;
      // Curated public-source cases are a separate signal: they never change the report status or counts.
      const publicSources = await sources.lookup(kind, normalized.provider, normalized.identifier!);
      return {
        status: !matches.length ? 'NO_REPORTS_FOUND' : approvedReports ? 'REPORTED' : 'MENTIONED',
        display: { type: kind, providerLabel: providerLabel(kind, normalized.provider), masked: mask(kind, normalized.identifier, normalized.label) },
        reportCount: matches.length, approvedReportCount: approvedReports, matches, publicSources,
        disclaimer: 'Hasil ini berasal dari laporan pengguna dan bukan putusan. Belum ada laporan bukan jaminan transaksi aman.',
      };
    },

    async map(periodInput: unknown) {
      const period = parse(z.enum(['90d', 'all']).default('90d'), periodInput);
      const since = period === '90d' ? new Date(Date.now() - 90 * 86400_000) : undefined;
      const scope = and(eq(reports.status, 'PUBLISHED'), eq(reports.kind, 'REPORT'), since ? gte(reports.createdAt, since) : undefined);
      const located = await db.select({ code: intelItems.districtCode, count: sql<number>`count(distinct ${intelItems.reportId})::int` })
        .from(intelItems).innerJoin(reports, eq(reports.id, intelItems.reportId))
        .where(and(scope, eq(intelItems.kind, 'LOCATION'), eq(intelItems.status, 'APPROVED'), isNull(intelItems.hiddenAt)))
        .groupBy(intelItems.districtCode);
      const [{ total }] = await db.select({ total: sql<number>`count(*)::int` }).from(reports).where(scope);
      const [{ placed }] = await db.select({ placed: sql<number>`count(distinct ${intelItems.reportId})::int` }).from(intelItems)
        .innerJoin(reports, eq(reports.id, intelItems.reportId))
        .where(and(scope, eq(intelItems.kind, 'LOCATION'), eq(intelItems.status, 'APPROVED'), isNull(intelItems.hiddenAt)));
      return {
        period, total, unknownCount: total - placed,
        districts: located.flatMap(row => { const d = district(row.code); return d ? [{ ...d, count: row.count }] : []; }).sort((a, b) => b.count - a.count),
      };
    },

    async districtReports(code: string, periodInput: unknown) {
      const period = parse(z.enum(['90d', 'all']).default('90d'), periodInput);
      if (!district(code)) throw new AppError(404, 'DISTRICT_NOT_FOUND');
      const since = period === '90d' ? new Date(Date.now() - 90 * 86400_000) : undefined;
      const rows = await db.selectDistinctOn([reports.id], { report: reports }).from(intelItems).innerJoin(reports, eq(reports.id, intelItems.reportId))
        .where(and(eq(reports.status, 'PUBLISHED'), eq(reports.kind, 'REPORT'), since ? gte(reports.createdAt, since) : undefined, eq(intelItems.kind, 'LOCATION'),
          eq(intelItems.districtCode, code), eq(intelItems.status, 'APPROVED'), isNull(intelItems.hiddenAt)))
        .orderBy(desc(reports.id)).limit(30);
      return { items: await reportService.summaries(rows.map(r => r.report)) };
    },

    async profile(publicId: string) {
      const user = await ctx.actors.userByPublicId(parse(z.uuid(), publicId));
      if (!user) throw new AppError(404, 'PROFILE_NOT_FOUND');
      const { id, ...persona } = user;
      const [{ reportCount }] = await db.select({ reportCount: sql<number>`count(*)::int` }).from(reports).where(and(eq(reports.authorId, id), eq(reports.status, 'PUBLISHED')));
      const [{ intelCount }] = await db.select({ intelCount: sql<number>`count(*)::int` }).from(intelItems)
        .where(and(eq(intelItems.authorId, id), eq(intelItems.status, 'APPROVED'), isNull(intelItems.hiddenAt), sql`${intelItems.kind} <> 'REPORT'`));
      const [{ messageCount }] = await db.select({ messageCount: sql<number>`count(*)::int` }).from(messages).where(and(eq(messages.authorId, id), isNull(messages.hiddenAt)));
      const { items } = await reportService.list({ author: id });
      return { persona, stats: { reports: reportCount, approvedIntel: intelCount, messages: messageCount }, reports: items.slice(0, 10) };
    },

    async stats() {
      const [row] = await db.select({
        reports: sql<number>`count(*) filter (where ${reports.status} = 'PUBLISHED' and ${reports.kind} = 'REPORT')::int`,
      }).from(reports);
      const [intel] = await db.select({ n: sql<number>`count(*)::int` }).from(intelItems).innerJoin(reports, eq(reports.id, intelItems.reportId))
        .where(and(isNull(intelItems.hiddenAt), sql`${intelItems.kind} <> 'REPORT'`, eq(reports.kind, 'REPORT')));
      return { reports: row.reports, intel: intel.n, districts: districts.length };
    },
  };
}

export { unknownPersona };
