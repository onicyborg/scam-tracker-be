import { check, index, integer, pgTable, primaryKey, text, timestamp, uuid, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { v7 } from 'uuid';
import { investigationCases } from '../cases/schema';

const time = (name: string) => timestamp(name, { withTimezone: true }).notNull().defaultNow();
export const forumPosts = pgTable('forum_posts', {
  id: uuid().primaryKey().$defaultFn(v7),
  threadId: uuid('thread_id').references((): AnyPgColumn => forumPosts.id),
  caseId: uuid('case_id').references(() => investigationCases.id),
  authorId: uuid('author_id').notNull(),
  alias: text().notNull(),
  version: integer().notNull().default(1),
  publicVersion: integer('public_version'),
  photoKey: text('photo_key'),
  hiddenAt: timestamp('hidden_at', { withTimezone: true }),
  createdAt: time('created_at'),
}, table => [
  index('forum_scope_feed').on(table.caseId, table.threadId, table.id),
  index('forum_author_feed').on(table.authorId, table.id),
]);
export const forumRevisions = pgTable('forum_revisions', {
  postId: uuid('post_id').notNull().references(() => forumPosts.id),
  version: integer().notNull(),
  title: text().notNull(),
  body: text().notNull(),
  quoteId: uuid('quote_id').references(() => forumPosts.id),
  state: text().$type<'VISIBLE' | 'PENDING' | 'REJECTED'>().notNull(),
  reason: text(),
  createdAt: time('created_at'),
}, table => [
  primaryKey({ columns: [table.postId, table.version] }),
  index('forum_pending').on(table.postId).where(sql`${table.state} = 'PENDING'`),
  check('forum_revision_state', sql`${table.state} in ('VISIBLE','PENDING','REJECTED')`),
]);
export const forumFlags = pgTable('forum_flags', {
  postId: uuid('post_id').notNull().references(() => forumPosts.id),
  reporterId: uuid('reporter_id').notNull(),
  reason: text().notNull(),
  createdAt: time('created_at'),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
}, table => [
  primaryKey({ columns: [table.postId, table.reporterId] }),
  index('forum_unresolved_flags').on(table.postId).where(sql`${table.resolvedAt} is null`),
]);
