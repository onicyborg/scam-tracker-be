import { sql } from 'drizzle-orm';
import { index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { v7 } from 'uuid';
import type { ReportFields } from '../../contracts/reports-v1';

import { investigationCases } from '../cases/schema';

const dates = (name: string) => timestamp(name, { withTimezone: true });
const id = () => uuid().primaryKey().$defaultFn(v7);
export const reportStatus = pgEnum('report_status', ['DRAFT','PENDING_REVIEW','NEEDS_EVIDENCE','APPROVED','REJECTED','RETRACTED']);
export const evidenceStatus = pgEnum('report_evidence_status', ['AWAITING_UPLOAD','QUEUED','CLEAN','REJECTED','FAILED']);

export const reports = pgTable('reports', {
  id: id(),
  publicId: uuid('public_id').defaultRandom().notNull().unique(),
  caseId: uuid('case_id').unique().references(() => investigationCases.id),
  ownerId: uuid('owner_id').notNull(),
  version: integer().notNull().default(1),
  state: reportStatus().notNull().default('DRAFT'),
  fields: jsonb().$type<ReportFields>().notNull(),
  targetDigest: text('target_digest'),
  updatedAt: dates('updated_at').notNull().defaultNow(),
  expiresAt: dates('expires_at'),
  remindAt: dates('remind_at'),
  legalHold: dates('legal_hold_at'),
  firstSubmittedAt: dates('first_submitted_at'),
}, table => [index('report_owner_updated').on(table.ownerId, table.updatedAt),
  index('report_draft_expiry').on(table.expiresAt).where(sql`${table.state} = 'DRAFT'`)]);

export const reportEvidence = pgTable('report_evidence', {
  id: id(),
  publicId: uuid('public_id').defaultRandom().notNull().unique(),
  reportId: uuid('report_id').notNull().references(() => reports.id),
  disputeId: uuid('dispute_id'),
  disputeParty: text('dispute_party'),
  mime: text().notNull(),
  size: integer().notNull(),
  state: evidenceStatus().notNull().default('AWAITING_UPLOAD'),
  quarantineKey: text('quarantine_key').notNull().unique(),
  expiresAt: dates('expires_at').notNull(),
  receivedAt: dates('received_at'),
  sha256: text(),
  originalKey: text('original_key'),
  derivativeKey: text('derivative_key'),
  reason: text(),
}, table => [index('report_evidence_report').on(table.reportId), index('report_evidence_dispute').on(table.disputeId, table.disputeParty)]);

export const reportEvents = pgTable('report_events', {
  id: id(),
  reportId: uuid('report_id').notNull().references(() => reports.id),
  actorId: uuid('actor_id').notNull(),
  action: text().notNull(),
  version: integer().notNull(),
  details: jsonb().$type<Record<string, unknown>>().notNull(),
  createdAt: dates('created_at').notNull().defaultNow(),
}, table => [index('report_events_history').on(table.reportId, table.createdAt)]);

export const reportSubmissions = pgTable('report_submissions', {
  ownerId: uuid('owner_id').notNull(),
  key: uuid().notNull(),
  requestHash: text('request_hash').notNull(),
  result: jsonb().$type<{ id: string; state: 'PENDING_REVIEW'; version: number }>().notNull(),
  day: text().notNull(),
  agreementVersion: text('agreement_version').notNull(),
  acceptedAt: dates('accepted_at').notNull(),
}, table => [primaryKey({ columns: [table.ownerId, table.key] }), index('report_quota_day').on(table.ownerId, table.day)]);

export const reportOutbox = pgTable('report_outbox', {
  id: id(),
  topic: text().notNull(),
  resourceId: uuid('resource_id').notNull(),
  version: integer().notNull(),
  requestId: uuid('request_id'),
  publishedAt: dates('published_at'),
  createdAt: dates('created_at').notNull().defaultNow(),
}, table => [uniqueIndex('report_outbox_event').on(table.topic, table.resourceId, table.version),
  index('report_outbox_pending').on(table.createdAt).where(sql`${table.publishedAt} IS NULL`)]);

export const reportContributions = pgTable('report_contributions', {
  ownerId: uuid('owner_id').primaryKey(),
  suspendedUntil: dates('suspended_until'),
  overrideLimit: integer('override_limit'),
  overrideUntil: dates('override_until'),
});

export const redactionState = pgEnum('evidence_redaction_state', ['QUEUED', 'READY', 'REJECTED', 'FAILED']);
export const evidenceRedactions = pgTable('evidence_redactions', {
  id: id(),
  publicId: uuid('public_id').defaultRandom().notNull().unique(),
  evidenceId: uuid('evidence_id').notNull().references(() => reportEvidence.id),
  actorId: uuid('actor_id').notNull(),
  rectangles: jsonb().$type<import('../../contracts/reports-v1').RedactionRectangle[]>().notNull(),
  state: redactionState().notNull().default('QUEUED'),
  objectKey: text('object_key'),
  createdAt: dates('created_at').notNull().defaultNow(),
}, table => [index('evidence_redaction_evidence').on(table.evidenceId)]);
