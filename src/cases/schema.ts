import { boolean, check, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { v7 } from 'uuid';
import { caseRoles, type CaseContent } from '../../contracts/cases-v1';

export const caseRole = pgEnum('case_role', caseRoles);

export const investigationCases = pgTable('investigation_cases', {
  id: uuid().primaryKey().$defaultFn(v7),
  ownerId: uuid('owner_id').notNull(),
  title: text().notNull(),
  description: text().notNull(),
  version: integer().notNull().default(1),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [check('case_version_positive', sql`${table.version} > 0`)]);

export const caseMembers = pgTable('case_members', {
  caseId: uuid('case_id').notNull().references(() => investigationCases.id),
  userId: uuid('user_id').notNull(),
  publicUserId: uuid('public_user_id').notNull(),
  alias: text().notNull(),
  role: caseRole().notNull(),
  accepted: boolean().notNull().default(false),
}, table => [
  primaryKey({ columns: [table.caseId, table.userId] }),
  index('case_members_user').on(table.userId, table.caseId),
]);

export const canvasSnapshots = pgTable('canvas_snapshots', {
  caseId: uuid('case_id').notNull().references(() => investigationCases.id),
  version: integer().notNull(),
  content: jsonb().$type<CaseContent>().notNull(),
  actorId: uuid('actor_id').notNull(),
  action: text().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.caseId, table.version] })]);
