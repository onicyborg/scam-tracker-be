import { sql } from 'drizzle-orm';
import { bigint, check, date, doublePrecision, index, jsonb, pgTable, text, timestamp, unique, uniqueIndex, uuid, integer } from 'drizzle-orm/pg-core';
import { v7 } from 'uuid';

const time = (name: string) => timestamp(name, { withTimezone: true });
const id = () => uuid().primaryKey().$defaultFn(v7);

export const reports = pgTable('reports', {
  id: id(),
  code: text().notNull().unique(),
  authorId: uuid('author_id').notNull(),
  title: text().notNull(),
  category: text().notNull(),
  story: text().notNull(),
  incidentDate: date('incident_date'),
  lossAmount: bigint('loss_amount', { mode: 'number' }),
  districtCode: text('district_code'),
  status: text().$type<'PUBLISHED' | 'HIDDEN' | 'WITHDRAWN'>().notNull().default('PUBLISHED'),
  /** PUBLIC_SOURCE rows are the discussion and canvas room of a public-source case: never counted or listed as a report. */
  kind: text().$type<'REPORT' | 'PUBLIC_SOURCE'>().notNull().default('REPORT'),
  agreementVersion: text('agreement_version').notNull(),
  agreedAt: time('agreed_at').notNull(),
  idempotencyKey: uuid('idempotency_key').notNull(),
  hiddenReason: text('hidden_reason'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, t => [
  index('reports_status_id').on(t.status, t.id),
  index('reports_author').on(t.authorId, t.id),
  uniqueIndex('reports_author_idempotency').on(t.authorId, t.idempotencyKey),
  check('reports_status', sql`${t.status} in ('PUBLISHED','HIDDEN','WITHDRAWN')`),
  check('reports_kind', sql`${t.kind} in ('REPORT','PUBLIC_SOURCE')`),
  check('reports_loss', sql`${t.lossAmount} is null or ${t.lossAmount} >= 0`),
]);

export const intelItems = pgTable('intel_items', {
  id: id(),
  reportId: uuid('report_id').notNull().references(() => reports.id, { onDelete: 'cascade' }),
  parentId: uuid('parent_id'),
  kind: text().notNull(),
  label: text().notNull(),
  provider: text(),
  identifier: text(),
  districtCode: text('district_code'),
  /** Approximate point for LOCATION, rounded to about 100 m before it is stored. */
  lat: doublePrecision(),
  lng: doublePrecision(),
  /** Display-only extras: the recipient name the reporter saw, or the merchant name and city inside a QRIS. */
  details: jsonb().$type<{ ownerName?: string; city?: string }>(),
  relation: text(),
  note: text(),
  status: text().$type<'PROPOSED' | 'APPROVED' | 'REJECTED'>().notNull(),
  authorId: uuid('author_id').notNull(),
  sourceMessageId: uuid('source_message_id'),
  attachmentId: uuid('attachment_id'),
  decidedBy: uuid('decided_by'),
  decidedAt: time('decided_at'),
  decisionNote: text('decision_note'),
  hiddenAt: time('hidden_at'),
  hiddenReason: text('hidden_reason'),
  createdAt: time('created_at').notNull().defaultNow(),
}, t => [
  index('intel_report').on(t.reportId, t.id),
  index('intel_lookup').on(t.kind, t.provider, t.identifier).where(sql`${t.identifier} is not null`),
  index('intel_district').on(t.districtCode).where(sql`${t.districtCode} is not null`),
  check('intel_status', sql`${t.status} in ('PROPOSED','APPROVED','REJECTED')`),
  check('intel_root', sql`(${t.kind} = 'REPORT') = (${t.parentId} is null)`),
  check('intel_point', sql`(${t.lat} is null) = (${t.lng} is null) and (${t.lat} is null or (${t.lat} between -90 and 90 and ${t.lng} between -180 and 180))`),
]);

export const messages = pgTable('messages', {
  id: id(),
  reportId: uuid('report_id').notNull().references(() => reports.id, { onDelete: 'cascade' }),
  authorId: uuid('author_id').notNull(),
  body: text().notNull(),
  replyToId: uuid('reply_to_id'),
  attachmentId: uuid('attachment_id'),
  clientKey: uuid('client_key').notNull(),
  hiddenAt: time('hidden_at'),
  hiddenReason: text('hidden_reason'),
  createdAt: time('created_at').notNull().defaultNow(),
}, t => [
  index('messages_report').on(t.reportId, t.id),
  uniqueIndex('messages_client_key').on(t.authorId, t.clientKey),
]);

export const attachments = pgTable('attachments', {
  id: id(),
  ownerId: uuid('owner_id').notNull(),
  purpose: text().$type<'EVIDENCE' | 'CHAT' | 'INTEL' | 'SOURCE'>().notNull(),
  reportId: uuid('report_id'),
  storageKey: text('storage_key').notNull(),
  mime: text().notNull(),
  name: text().notNull(),
  size: integer().notNull(),
  sha256: text(),
  scanStatus: text('scan_status').$type<'PENDING' | 'CLEAN' | 'REJECTED'>().notNull().default('PENDING'),
  scanNote: text('scan_note'),
  attempts: integer().notNull().default(0),
  createdAt: time('created_at').notNull().defaultNow(),
  scannedAt: time('scanned_at'),
}, t => [
  index('attachments_pending').on(t.createdAt).where(sql`${t.scanStatus} = 'PENDING'`),
  index('attachments_report').on(t.reportId),
  check('attachments_purpose', sql`${t.purpose} in ('EVIDENCE','CHAT','INTEL','SOURCE')`),
]);

export const flags = pgTable('flags', {
  id: id(),
  kind: text().$type<'ABUSE' | 'DISPUTE'>().notNull(),
  targetType: text('target_type').$type<'REPORT' | 'MESSAGE' | 'INTEL'>().notNull(),
  targetId: uuid('target_id').notNull(),
  reportId: uuid('report_id').notNull().references(() => reports.id, { onDelete: 'cascade' }),
  reporterId: uuid('reporter_id').notNull(),
  reason: text().notNull(),
  status: text().$type<'OPEN' | 'RESOLVED' | 'DISMISSED'>().notNull().default('OPEN'),
  resolution: text(),
  resolvedBy: uuid('resolved_by'),
  resolvedAt: time('resolved_at'),
  createdAt: time('created_at').notNull().defaultNow(),
}, t => [
  index('flags_status').on(t.status, t.id),
  uniqueIndex('flags_open_once').on(t.reporterId, t.targetType, t.targetId).where(sql`${t.status} = 'OPEN'`),
]);

export const notifications = pgTable('notifications', {
  id: id(),
  userId: uuid('user_id').notNull(),
  type: text().notNull(),
  reportCode: text('report_code'),
  title: text().notNull(),
  body: text().notNull(),
  readAt: time('read_at'),
  createdAt: time('created_at').notNull().defaultNow(),
}, t => [index('notifications_user').on(t.userId, t.id)]);

export const exportsTable = pgTable('exports', {
  id: id(),
  reportId: uuid('report_id').notNull().references(() => reports.id, { onDelete: 'cascade' }),
  requesterId: uuid('requester_id').notNull(),
  status: text().$type<'PENDING' | 'READY' | 'FAILED'>().notNull().default('PENDING'),
  storageKey: text('storage_key'),
  attempts: integer().notNull().default(0),
  createdAt: time('created_at').notNull().defaultNow(),
  finishedAt: time('finished_at'),
  expiresAt: time('expires_at'),
}, t => [index('exports_pending').on(t.createdAt).where(sql`${t.status} = 'PENDING'`)]);

export const suspensions = pgTable('suspensions', {
  userId: uuid('user_id').primaryKey(),
  reason: text().notNull(),
  until: time('until'),
  actorId: uuid('actor_id').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
});

export const auditEvents = pgTable('audit_events', {
  id: id(),
  actorId: uuid('actor_id').notNull(),
  action: text().notNull(),
  targetType: text('target_type').notNull(),
  targetId: text('target_id').notNull(),
  reason: text(),
  meta: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  createdAt: time('created_at').notNull().defaultNow(),
}, t => [index('audit_target').on(t.targetType, t.targetId)]);

/**
 * Cases a Super Admin curated from public posts (Facebook groups, X, Instagram, TikTok, Threads or another public web page), kept apart from reports.
 * They have no author who owns them; only the identifiers and a short modus are ever shown publicly.
 * The source link, evidence files and internal note stay staff-only.
 */
export const sourceCases = pgTable('source_cases', {
  id: id(),
  source: text().$type<'FACEBOOK_GROUP' | 'X' | 'INSTAGRAM' | 'TIKTOK' | 'THREADS' | 'WEB'>().notNull(),
  sourceUrl: text('source_url').notNull(),
  /** First day of the month the post was published; only the month is shown. */
  postedOn: date('posted_on').notNull(),
  modus: text().notNull(),
  note: text(),
  evidenceIds: uuid('evidence_ids').array().notNull(),
  status: text().$type<'ACTIVE' | 'HIDDEN'>().notNull().default('ACTIVE'),
  hiddenReason: text('hidden_reason'),
  createdBy: uuid('created_by').notNull(),
  /** The room (a PUBLIC_SOURCE row in reports) that holds this case's discussion and canvas. */
  reportId: uuid('report_id').unique().references(() => reports.id),
  reviewAt: date('review_at').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, t => [
  index('source_cases_status').on(t.status, t.id),
  check('source_cases_source', sql`${t.source} in ('FACEBOOK_GROUP','X','INSTAGRAM','TIKTOK','THREADS','WEB')`),
  check('source_cases_status_check', sql`${t.status} in ('ACTIVE','HIDDEN')`),
  check('source_cases_evidence', sql`cardinality(${t.evidenceIds}) between 1 and 6`),
]);

export const sourceTargets = pgTable('source_targets', {
  id: id(),
  caseId: uuid('case_id').notNull().references(() => sourceCases.id, { onDelete: 'cascade' }),
  kind: text().$type<'BANK' | 'WALLET' | 'PHONE' | 'QRIS'>().notNull(),
  provider: text(),
  identifier: text().notNull(),
}, t => [
  index('source_targets_lookup').on(t.kind, t.provider, t.identifier),
  unique('source_targets_once').on(t.caseId, t.kind, t.provider, t.identifier).nullsNotDistinct(),
  check('source_targets_kind', sql`${t.kind} in ('BANK','WALLET','PHONE','QRIS')`),
]);

export const sourceCorrections = pgTable('source_corrections', {
  id: id(),
  caseId: uuid('case_id').notNull().references(() => sourceCases.id, { onDelete: 'cascade' }),
  reporterId: uuid('reporter_id').notNull(),
  reason: text().notNull(),
  status: text().$type<'OPEN' | 'RESOLVED' | 'DISMISSED'>().notNull().default('OPEN'),
  resolution: text(),
  resolvedBy: uuid('resolved_by'),
  resolvedAt: time('resolved_at'),
  createdAt: time('created_at').notNull().defaultNow(),
}, t => [
  index('source_corrections_status').on(t.status, t.id),
  uniqueIndex('source_corrections_open_once').on(t.reporterId, t.caseId).where(sql`${t.status} = 'OPEN'`),
  check('source_corrections_status_check', sql`${t.status} in ('OPEN','RESOLVED','DISMISSED')`),
]);
