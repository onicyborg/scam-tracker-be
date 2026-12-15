import { sql } from 'drizzle-orm';
import { boolean, index, integer, uniqueIndex, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const spike = pgSchema('identity_vault');
const time = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => time('created_at').notNull().defaultNow();
const updatedAt = () => time('updated_at').notNull().defaultNow();

export const user = spike.table('users', {
  id: uuid().primaryKey(),
  name: text().notNull().unique(),
  publicId: uuid('public_id').notNull().unique().defaultRandom(),
  email: text().notNull().unique(),
  emailCiphertext: text('email_ciphertext').notNull(),
  emailVerified: boolean('email_verified').notNull().default(false),
  emailVerifiedAt: time('email_verified_at'),
  twoFactorEnabled: boolean('two_factor_enabled').notNull().default(false),
  image: text(),
  avatarSeed: text('avatar_seed').notNull().default(sql`substr(md5(random()::text), 1, 12)`),
  avatarColor: text('avatar_color').notNull().default('teal'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const session = spike.table('sessions', {
  id: uuid().primaryKey(),
  expiresAt: time('expires_at').notNull(),
  token: text().notNull().unique(),
  recoveryRequired: boolean('recovery_required').notNull().default(false),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  userId: uuid('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
}, table => [index().on(table.userId)]);

export const account = spike.table('accounts', {
  id: uuid().primaryKey(),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  userId: uuid('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  idToken: text('id_token'),
  accessTokenExpiresAt: time('access_token_expires_at'),
  refreshTokenExpiresAt: time('refresh_token_expires_at'),
  scope: text(),
  password: text(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, table => [index().on(table.userId)]);

export const verification = spike.table('verifications', {
  id: uuid().primaryKey(),
  identifier: text().notNull(),
  value: text().notNull(),
  expiresAt: time('expires_at').notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, table => [index().on(table.identifier)]);

export const twoFactor = spike.table('two_factors', {
  id: uuid().primaryKey(),
  userId: uuid('user_id').notNull().unique().references(() => user.id, { onDelete: 'cascade' }),
  secret: text().notNull(),
  backupCodes: text('backup_codes').notNull(),
  verified: boolean().notNull().default(false),
  failedVerificationCount: integer('failed_verification_count').notNull().default(0),
  lockedUntil: time('locked_until'),
});

export const staffRole = spike.table('staff_roles', {
  userId: uuid('user_id').primaryKey().references(() => user.id, { onDelete: 'cascade' }),
  role: text().notNull(),
});

export const staffRoleAudit = spike.table('staff_role_audit', {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  userId: uuid('user_id').notNull(),
  databaseActor: text('database_actor').notNull(),
  previousRole: text('previous_role'),
  nextRole: text('next_role'),
  createdAt: createdAt(),
});

export const identityAudit = spike.table('identity_access_logs', {
  id: uuid().primaryKey(),
  actorId: uuid('actor_id').notNull(),
  targetId: uuid('target_id').notNull(),
  purpose: text().notNull(),
  reauthAt: time('reauth_at').notNull(),
  createdAt: createdAt(),
});

export const tables = { user, session, account, verification, twoFactor };

export const phones = spike.table('verified_phones', {
  userId: uuid('user_id').primaryKey().references(() => user.id, { onDelete: 'cascade' }),
  lookup: text().notNull().unique(),
  ciphertext: text().notNull(),
  verifiedAt: time('verified_at').notNull(),
});

export const phoneChallenges = spike.table('phone_challenges', {
  id: uuid().primaryKey(),
  userId: uuid('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  idempotencyKey: uuid('idempotency_key').notNull(),
  lookup: text().notNull(),
  ciphertext: text().notNull(),
  codeHash: text('code_hash').notNull(),
  status: text().notNull(),
  attempts: integer().notNull().default(5),
  expiresAt: time('expires_at').notNull(),
  providerMessageId: text('provider_message_id'),
}, table => [uniqueIndex().on(table.userId, table.idempotencyKey)]);

export const emailChanges = spike.table('email_changes', {
  userId: uuid('user_id').primaryKey().references(() => user.id, { onDelete: 'cascade' }),
  sessionId: uuid('session_id').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  originalLookup: text('original_lookup').notNull(),
  ciphertext: text().notNull(),
  expiresAt: time('expires_at').notNull(),
});

export const emailNotices = spike.table('email_change_notices', {
  id: uuid().primaryKey(),
  ciphertext: text().notNull(),
  nextAttempt: time('next_attempt').notNull().defaultNow(),
  attempts: integer().notNull().default(0),
});

export const profiles = spike.table('profiles', {
  userId: uuid('user_id').primaryKey().references(() => user.id, { onDelete: 'cascade' }),
  ciphertext: text().notNull(),
  completedAt: time('completed_at').notNull(),
  updatedAt: updatedAt(),
});
