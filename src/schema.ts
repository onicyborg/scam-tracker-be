import { boolean, check, index, pgEnum, pgTable, smallint, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { v7 } from 'uuid';
import { reports } from './reports/schema';

export const smokeRuns = pgTable('foundation_smoke_runs', {
  id: uuid().primaryKey().$defaultFn(v7),
});

export const smokeResults = pgTable('foundation_smoke_results', {
  id: uuid().primaryKey().$defaultFn(v7),
  runId: uuid('run_id').notNull().references(() => smokeRuns.id),
});

export const checkerIdentifierType = pgEnum('checker_identifier_type', ['BANK', 'WALLET', 'QRIS']);
export const checkerPublicationState = pgEnum('checker_publication_state', ['DRAFT', 'PENDING', 'APPROVED', 'RESTRICTED', 'WITHDRAWN']);
export const checkerAssessment = pgEnum('checker_assessment', ['REPORTED', 'CORROBORATED', 'OFFICIAL_CONFIRMATION']);

export const checkerIdentifiers = pgTable('checker_identifiers', {
  id: uuid().primaryKey().$defaultFn(v7),
  type: checkerIdentifierType().notNull(),
  namespace: varchar({ length: 64 }).notNull(),
  digest: varchar({ length: 64 }).notNull(),
  keyVersion: smallint('key_version').notNull().default(1),
  conflicted: boolean().notNull().default(false),
}, table => [uniqueIndex('checker_identifier_exact_idx').on(table.type, table.namespace, table.keyVersion, table.digest)]);

export const checkerPublications = pgTable('checker_publications', {
  id: uuid().primaryKey().$defaultFn(v7),
  identifierId: uuid('identifier_id').notNull().references(() => checkerIdentifiers.id),
  reportId: uuid('report_id').references(() => reports.id),
  publicId: uuid('public_id').defaultRandom().notNull().unique(),
  sourceGroup: varchar('source_group', { length: 100 }),
  sourceProof: varchar('source_proof', { length: 64 }),
  approvalReviewId: uuid('approval_review_id'),
  state: checkerPublicationState().notNull().default('DRAFT'),
  assessment: checkerAssessment().notNull().default('REPORTED'),
  summary: varchar({ length: 1000 }),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  disputed: boolean().notNull().default(false),
}, table => [
  index('checker_publication_report').on(table.reportId),
  index('checker_approved_publication_idx').on(table.identifierId, table.reviewedAt).where(sql`${table.state} = 'APPROVED'`),
  check('checker_approved_publication_content', sql`${table.state} <> 'APPROVED' OR (${table.summary} IS NOT NULL AND length(trim(${table.summary})) > 0 AND ${table.reviewedAt} IS NOT NULL)`),
]);

export * from './reports/schema';
export * from './operations/schema';

export * from './cases/schema';

export * from './community/schema';
export * from './maps/schema';
export * from './exports/schema';
