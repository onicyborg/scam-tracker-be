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

export const caseJoinRequests = pgTable('case_join_requests', {
  caseId: uuid('case_id').notNull().references(() => investigationCases.id),
  userId: uuid('user_id').notNull(),
  publicUserId: uuid('public_user_id').notNull(),
  alias: text().notNull(),
  status: text().$type<'pending' | 'approved' | 'rejected'>().notNull().default('pending'),
}, table => [primaryKey({ columns: [table.caseId, table.userId] })]);

export type CaseDocument = {
  summary: string;
  findings: { id: string; label: string; status: string; sources: string[] }[];
  chronology: { id: string; title: string; date: string | null }[];
};
export const caseDocuments = pgTable('case_documents', {
  caseId: uuid('case_id').notNull().references(() => investigationCases.id),
  version: integer().notNull(),
  canvasVersion: integer('canvas_version').notNull(),
  authorId: uuid('author_id').notNull(),
  content: jsonb().$type<CaseDocument>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.caseId, table.version] })]);

export const caseMerges = pgTable('case_merges', {
  id: uuid().primaryKey().$defaultFn(v7),
  first: uuid().notNull().references(() => investigationCases.id),
  second: uuid().notNull().references(() => investigationCases.id),
  proposer: uuid().notNull(),
  reason: text().notNull(),
  firstApproved: boolean('first_approved').notNull().default(false),
  secondApproved: boolean('second_approved').notNull().default(false),
  rejected: boolean().notNull().default(false),
  mergedId: uuid('merged_id').references(() => investigationCases.id),
}, t => [index('merge_first').on(t.first), index('merge_second').on(t.second)]);
