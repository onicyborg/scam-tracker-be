import { check, doublePrecision, index, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { v7 } from 'uuid';
import { investigationCases } from '../cases/schema';
import { reports } from '../reports/schema';

export const mapIncidents = pgTable('map_incidents', {
  id: uuid().primaryKey().$defaultFn(v7),
  district: text(),
  approvedBy: uuid('approved_by').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export const mapIncidentReports = pgTable('map_incident_reports', {
  reportId: uuid('report_id').primaryKey().references(() => reports.id),
  incidentId: uuid('incident_id').notNull().references(() => mapIncidents.id),
}, table => [index('map_incident_reports_incident').on(table.incidentId)]);
export const caseLocations = pgTable('case_locations', {
  id: uuid().primaryKey().$defaultFn(v7),
  caseId: uuid('case_id').notNull().references(() => investigationCases.id),
  createdBy: uuid('created_by').notNull(),
  eventId: uuid('event_id'),
  snapshotVersion: integer('snapshot_version').notNull(),
  district: text(),
  precision: text().$type<'exact' | 'estimated' | 'unknown'>().notNull(),
  source: text().notNull(),
  latitude: doublePrecision(),
  longitude: doublePrecision(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index('case_locations_case').on(table.caseId, table.id),
  check('case_location_precision', sql`${table.precision} in ('exact','estimated','unknown')`),
]);
