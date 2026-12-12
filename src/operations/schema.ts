import { sql } from 'drizzle-orm';
import { boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { v7 } from 'uuid';
import type { NoticeKind, QuotaPolicy } from '../../contracts/operations-v1';
import { reports } from '../reports/schema';

const uuidv7 = () => uuid().primaryKey().$defaultFn(v7);
const time = (name: string) => timestamp(name, { withTimezone: true });

export const reportReviews = pgTable('report_reviews', {
  id: uuidv7(),
  reportId: uuid('report_id').notNull().references(() => reports.id),
  actorId: uuid('actor_id').notNull(),
  reportVersion: integer('report_version').notNull(),
  decision: text().notNull(),
  reason: text().notNull(),
  checklist: jsonb().$type<Record<string, unknown>>(),
  createdAt: time('created_at').notNull().defaultNow(),
}, table => [index('report_reviews_report').on(table.reportId, table.createdAt)]);

export const operationsAudit = pgTable('operations_audit', {
  id: uuidv7(),
  actorId: uuid('actor_id').notNull(),
  action: text().notNull(),
  subject: uuid().notNull(),
  reason: text().notNull(),
  requestId: uuid('request_id').notNull(),
  details: jsonb().$type<Record<string, unknown>>().notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, table => [index('operations_audit_created').on(table.createdAt, table.id)]);

export const quotaPolicies = pgTable('quota_policies', {
  version: integer().primaryKey(),
  policy: jsonb().$type<QuotaPolicy>().notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
});

export const memberNotices = pgTable('member_notices', {
  id: uuidv7(),
  ownerId: uuid('owner_id').notNull(),
  kind: text().$type<NoticeKind>().notNull(),
  resource: uuid().notNull(),
  dedupe: text().notNull().unique(),
  deadline: time('deadline'),
  readAt: time('read_at'),
  emailSentAt: time('email_sent_at'),
  emailClaimedAt: time('email_claimed_at'),
  createdAt: time('created_at').notNull().defaultNow(),
}, table => [index('member_notices_owner_created').on(table.ownerId, table.createdAt)]);

export const evidenceCleanup = pgTable('evidence_cleanup', {
  key: text().primaryKey(),
  createdAt: time('created_at').notNull().defaultNow(),
});
export const memberPreferences = pgTable('member_preferences', {
  ownerId: uuid('owner_id').primaryKey(),
  email: boolean().notNull().default(false),
});
export const privacyRequests = pgTable('privacy_requests', {
  id: uuidv7(),
  publicId: uuid('public_id').notNull().defaultRandom().unique(),
  ownerId: uuid('owner_id').notNull(),
  kind: text().notNull(),
  explanation: text().notNull(),
  state: text().notNull().default('OPEN'),
  response: text(),
  version: integer().notNull().default(1),
  createdAt: time('created_at').notNull().defaultNow(),
}, table => [index('privacy_requests_owner').on(table.ownerId, table.createdAt)]);

export const disputes = pgTable('disputes', {
  id: uuidv7(),
  publicId: uuid('public_id').notNull().defaultRandom().unique(),
  reportId: uuid('report_id').notNull().references(() => reports.id),
  publicationId: uuid('publication_id').notNull(),
  claimant: uuid().notNull(),
  relationship: text().notNull(),
  reason: text().notNull(),
  state: text().notNull().default('OPEN'),
  version: integer().notNull().default(1),
  claimantSummary: text('claimant_summary'),
  reporterSummary: text('reporter_summary'),
  reporterDeadline: time('reporter_deadline'),
  claimantCopy: uuid('claimant_copy'),
  reporterCopy: uuid('reporter_copy'),
  createdAt: time('created_at').notNull().defaultNow(),
}, table => [
  index('disputes_publication_state').on(table.publicationId, table.state),
  index('disputes_report').on(table.reportId),
  uniqueIndex('disputes_open_per_claimant').on(table.publicationId, table.claimant).where(sql`${table.state} <> 'RESOLVED'`),
]);

export const disputeResponses = pgTable('dispute_responses', {
  id: uuidv7(),
  disputeId: uuid('dispute_id').notNull().references(() => disputes.id),
  party: text().notNull(),
  content: text().notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, table => [index('dispute_responses_dispute').on(table.disputeId, table.createdAt)]);
