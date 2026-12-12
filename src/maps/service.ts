import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import districts from '../../contracts/districts.json';
import { canvasSnapshots } from '../cases/schema';
import { caseAccess, phaseAudit, type AppTx } from '../phase07-access';
import { reports } from '../reports/schema';
import { ReportError } from '../reports/service';
import { caseLocations, mapIncidentReports, mapIncidents } from './schema';

export const districtCatalog = districts;
const districtByCode = new Map(districts.map(district => [district.code, district]));
export const districtExists = (code: string) => districtByCode.has(code);
const dayMs = 24 * 60 * 60 * 1000;
type LocationInput = Pick<typeof caseLocations.$inferInsert, 'district' | 'precision' | 'source' | 'latitude' | 'longitude' | 'eventId'> & { expectedVersion?: number };

export async function registerApprovedIncident(tx: AppTx, reportId: string, moderator: string) {
  const [existing] = await tx.select({ reportId: mapIncidentReports.reportId }).from(mapIncidentReports)
    .where(eq(mapIncidentReports.reportId, reportId));
  if (existing) return;
  const [entry] = await tx.insert(mapIncidents).values({ approvedBy: moderator }).returning({ id: mapIncidents.id });
  await tx.insert(mapIncidentReports).values({ incidentId: entry.id, reportId });
}

export function createIncidentMap(pool: Pool) {
  const db = drizzle(pool);

  return {
    async aggregate(period: '90d' | 'all', now = new Date()) {
      const since = new Date(now.getTime() - 90 * dayMs).toISOString();
      const cutoff = period === '90d' ? sql`and first_published >= ${since}::timestamptz` : sql``;
      const { rows } = await db.execute<{ district: string | null; incidents: number }>(sql`
        with first_approvals as (
          select report_id, min(created_at) as first_published
          from report_reviews where decision = 'APPROVE' group by report_id
        ), eligible as (
          select i.id, i.district, min(a.first_published) as first_published
          from map_incidents i
          join map_incident_reports l on l.incident_id = i.id
          join reports r on r.id = l.report_id
          left join first_approvals a on a.report_id = r.id
          group by i.id
          having bool_or(r.state <> 'RETRACTED' and exists (
            select 1 from checker_publications p where p.report_id = r.id and p.state = 'APPROVED'
          ))
        )
        select district, count(*)::int as incidents from eligible
        where first_published is not null ${cutoff} group by district order by district
      `);
      let unknown = 0;
      const regions = rows.flatMap(row => {
        const district = row.district && districtByCode.get(row.district);
        if (!district) { unknown += row.incidents; return []; }
        return [{ ...district, count: row.incidents }];
      });
      return { period, unknown, regions };
    },
    listLocations(caseId: string, actor: string, cursor?: string) {
      return db.transaction(async tx => {
        await caseAccess(tx, caseId, actor, false);
        const rows = await tx.select({
          id: caseLocations.id, district: caseLocations.district, precision: caseLocations.precision, source: caseLocations.source,
          latitude: caseLocations.latitude, longitude: caseLocations.longitude, createdAt: caseLocations.createdAt,
          eventId: caseLocations.eventId, snapshotVersion: caseLocations.snapshotVersion,
        }).from(caseLocations).where(and(eq(caseLocations.caseId, caseId), cursor ? lt(caseLocations.id, cursor) : undefined))
          .orderBy(desc(caseLocations.id)).limit(51);
        const items = rows.slice(0, 50).map(item => ({ ...item, region: item.district ? districtByCode.get(item.district) : null }));
        return { items, nextCursor: rows.length > 50 ? items.at(-1)?.id : null };
      });
    },
    addLocation(caseId: string, actor: string, requestId: string, { expectedVersion, ...input }: LocationInput) {
      return db.transaction(async tx => {
        const { entry } = await caseAccess(tx, caseId, actor, true, 'editor');
        if (expectedVersion && entry.version !== expectedVersion) {
          throw new ReportError(409, 'VERSION_CONFLICT', { currentVersion: entry.version });
        }
        if (input.eventId) {
          const [snapshot] = await tx.select({ content: canvasSnapshots.content }).from(canvasSnapshots)
            .where(and(eq(canvasSnapshots.caseId, caseId), eq(canvasSnapshots.version, entry.version)));
          if (!snapshot?.content.events.some(event => event.id === input.eventId)) throw new ReportError(422, 'MAP_EVENT_INVALID');
        }
        if (input.district && !districtExists(input.district)) throw new ReportError(422, 'MAP_INVALID_DISTRICT');
        const [item] = await tx.insert(caseLocations).values({ ...input, caseId, createdBy: actor, snapshotVersion: entry.version }).returning({ id: caseLocations.id });
        await phaseAudit(tx, actor, requestId, caseId, 'CASE_LOCATION_ADDED', 'Private observation', { location: item.id, version: entry.version, event: input.eventId ?? null });
        return item;
      });
    },
    async listIncidents(cursor?: string) {
      const result = await db.execute<{ id: string; district: string | null; reports: string[]; updated_at: string }>(sql`
        select i.id, i.district, i.updated_at, array_agg(r.public_id::text order by r.public_id) as reports
        from map_incidents i
        join map_incident_reports l on l.incident_id = i.id join reports r on r.id = l.report_id
        ${cursor ? sql`where i.id < ${cursor}` : sql``}
        group by i.id order by i.id desc limit 31
      `);
      const items = result.rows.slice(0, 30);
      return { items, nextCursor: result.rows.length > 30 ? items.at(-1)?.id : null };
    },
    async decide(staff: string, requestId: string, input: { incidentId?: string; district: string | null; reports: string[]; reason: string }) {
      return db.transaction(async tx => {
        if (input.district && !districtExists(input.district)) throw new ReportError(422, 'MAP_INVALID_DISTRICT');
        const linked = await tx.select({ id: reports.id, publicId: reports.publicId }).from(reports)
          .where(inArray(reports.publicId, input.reports)).orderBy(reports.id).for('update');
        if (linked.length !== input.reports.length) throw new ReportError(404, 'MAP_REPORT_UNAVAILABLE');
        const auth = await tx.execute<{ report_id: string }>(sql`
          select distinct rr.report_id from report_reviews rr where rr.decision = 'APPROVE'
            and rr.report_id in (${sql.join(linked.map(row => sql`${row.id}::uuid`), sql`, `)})
        `);
        if (auth.rows.length !== linked.length) throw new ReportError(422, 'MAP_REPORT_UNAVAILABLE');
        await tx.execute(sql`select pg_advisory_xact_lock(701192)`);
        const previous = await tx.select().from(mapIncidentReports).where(inArray(mapIncidentReports.reportId, linked.map(row => row.id)));
        const [entry] = input.incidentId
          ? await tx.update(mapIncidents).set({ district: input.district, approvedBy: staff, updatedAt: new Date() })
            .where(eq(mapIncidents.id, input.incidentId)).returning()
          : await tx.insert(mapIncidents).values({ district: input.district, approvedBy: staff }).returning();
        if (!entry) throw new ReportError(404, 'MAP_INCIDENT_NOT_FOUND');
        for (const report of linked) {
          await tx.insert(mapIncidentReports).values({ incidentId: entry.id, reportId: report.id })
            .onConflictDoUpdate({ target: mapIncidentReports.reportId, set: { incidentId: entry.id } });
        }
        await phaseAudit(tx, staff, requestId, entry.id, 'MAP_INCIDENT_DECIDED', input.reason,
          { district: input.district, reports: input.reports, previousIncidents: [...new Set(previous.map(row => row.incidentId))] });
        return { id: entry.id };
      });
    },
  };
}
