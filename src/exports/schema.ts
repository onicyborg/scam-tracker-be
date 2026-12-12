import { boolean, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { v7 } from 'uuid';
import type { ExportFormat } from '../../contracts/phase07-v1';
import { caseMembers, investigationCases } from '../cases/schema';

export const originalExportAcl = pgTable('original_export_acl', {
  caseId: uuid('case_id').notNull().references(() => investigationCases.id),
  userId: uuid('user_id').notNull(),
}, table => [
  primaryKey({ columns: [table.caseId, table.userId] }),
  foreignKey({ columns: [table.caseId, table.userId], foreignColumns: [caseMembers.caseId, caseMembers.userId],
    name: 'original_export_acl_membership' }).onDelete('cascade'),
]);
export const caseExports = pgTable('case_exports', {
  id: uuid().primaryKey().$defaultFn(v7),
  caseId: uuid('case_id').notNull().references(() => investigationCases.id),
  requesterId: uuid('requester_id').notNull(),
  requestKey: uuid('request_key').notNull(),
  version: integer().notNull(),
  format: text().$type<ExportFormat>().notNull(),
  originals: boolean().notNull(),
  evidenceIds: jsonb('evidence_ids').$type<string[]>().notNull(),
  outputEvidenceIds: jsonb('output_evidence_ids').$type<string[]>().notNull().default([]),
  status: text().$type<'QUEUED' | 'RENDERING' | 'READY' | 'FAILED' | 'REVOKED'>().notNull().default('QUEUED'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, table => [
  uniqueIndex('case_export_request').on(table.requesterId, table.requestKey),
  index('case_export_requester').on(table.caseId, table.requesterId, table.id),
  index('case_export_dispatch').on(table.id).where(sql`${table.status} = 'QUEUED' and ${table.dispatchedAt} is null`),
  check('case_export_format', sql`${table.format} in ('pdf','csv','xlsx','json')`),
  check('case_export_status', sql`${table.status} in ('QUEUED','RENDERING','READY','FAILED','REVOKED')`),
]);
