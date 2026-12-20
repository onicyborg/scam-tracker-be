import { fromNodeHeaders } from 'better-auth/node';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type { IncomingHttpHeaders } from 'node:http';
import { v7 } from 'uuid';
import { z } from 'zod';
import { reservedAlias, type createAccountAuth } from '../auth';
import { type Actor, need } from '../core/actor';
import { AppError, parse } from '../core/errors';
import { paging } from '../core/paging';
import { passwordHashing } from '../password';
import { notifications } from '../schema';
import { audit, notify, type Context } from './context';

type AccountAuth = ReturnType<typeof createAccountAuth>;
export const avatarColors = ['teal', 'amber', 'sky', 'violet', 'rose', 'lime', 'slate', 'orange'] as const;

const profileInput = z.object({
  fullName: z.string().trim().min(3, 'Nama lengkap minimal 3 karakter.').max(100).regex(/^[\p{L} .,'-]+$/u, 'Nama hanya berisi huruf.'),
  birthDate: z.iso.date({ message: 'Tanggal lahir tidak valid.' }),
  gender: z.enum(['MALE', 'FEMALE'], { message: 'Pilih gender.' }),
  city: z.string().trim().max(80).nullish(),
  occupation: z.string().trim().max(80).nullish(),
  about: z.string().trim().max(300).nullish(),
}).strict().refine(value => {
  const age = (Date.now() - new Date(value.birthDate + 'T00:00:00Z').getTime()) / (365.25 * 86400_000);
  return age >= 13 && age <= 110;
}, { path: ['birthDate'], message: 'Usia minimal 13 tahun.' });
export type PrivateProfile = z.infer<typeof profileInput>;

const identityPurpose = z.enum(['DEFAMATION_CASE', 'ABUSE_INVESTIGATION', 'LAW_ENFORCEMENT_REQUEST', 'ACCOUNT_RECOVERY']);
/** How long one Super Admin re-authentication shows real identity data in the user directory. */
export const identityUnlockSeconds = 30 * 60;
type Unlock = { purpose: string; at: string; until: string };

const directoryQuery = z.object({
  q: z.string().trim().max(40).default(''),
  role: z.enum(['ANY', 'STAFF', 'SUPER_ADMIN', 'MODERATOR', 'NONE']).default('ANY'),
  level: z.enum(['ANY', 'VERIFIED', 'MEMBER', 'UNVERIFIED_EMAIL']).default('ANY'),
  status: z.enum(['ANY', 'ACTIVE', 'SUSPENDED']).default('ANY'),
  cursor: z.uuid().optional(),
  page: z.unknown().optional(),
  pageSize: z.unknown().optional(),
});

export function createAccount(ctx: Context, auth: AccountAuth, phoneStatus: (userId: string) => Promise<{ verified: boolean; masked: string | null }>, redis: Redis) {
  const { vault } = ctx;
  const unlockKey = (sessionId: string) => 'identity-unlock:' + sessionId;

  async function unlockOf(actor: Actor) {
    if (actor.staffRole !== 'SUPER_ADMIN') return null;
    const raw = await redis.get(unlockKey(actor.sessionId));
    return raw ? JSON.parse(raw) as Unlock : null;
  }
  const seal = (userId: string, profile: PrivateProfile) => auth.identity.seal('profile:' + userId, JSON.stringify(profile));
  const open = (userId: string, ciphertext: string) => JSON.parse(auth.identity.open('profile:' + userId, ciphertext)) as PrivateProfile;

  async function readProfile(userId: string) {
    const { rows: [row] } = await vault.query<{ ciphertext: string }>('SELECT ciphertext FROM identity_vault.profiles WHERE user_id = $1', [userId]);
    return row ? open(userId, row.ciphertext) : null;
  }

  /** Sensitive Super Admin actions confirm the password and a fresh TOTP code. */
  async function reauth(actor: Actor, headers: IncomingHttpHeaders, password: string, totp: string) {
    const { rows: [credential] } = await vault.query<{ password: string | null }>(
      `SELECT password FROM identity_vault.accounts WHERE user_id = $1 AND provider_id = 'credential'`, [actor.id]);
    if (!credential?.password || !await passwordHashing.verify({ hash: credential.password, password })) throw new AppError(403, 'REAUTH_REQUIRED');
    try { await auth.auth.api.verifyTOTP({ headers: fromNodeHeaders(headers), body: { code: totp } }); }
    catch { throw new AppError(403, 'REAUTH_REQUIRED'); }
  }

  async function maskedEmail(userId: string) {
    const { rows: [row] } = await vault.query<{ email: string; emailCiphertext: string }>(
      'SELECT email, email_ciphertext AS "emailCiphertext" FROM identity_vault.users WHERE id = $1', [userId]);
    if (!row) return null;
    return auth.identity.open('auth-email:' + row.email, row.emailCiphertext).replace(/^(.{1,2})[^@]*(@.*)$/, '$1•••$2');
  }

  return {
    async me(headers: IncomingHttpHeaders, actor: Actor | null) {
      const session = await auth.auth.api.getSession({ headers: fromNodeHeaders(headers), query: { disableCookieCache: true } });
      if (!session) throw new AppError(401, 'AUTH_REQUIRED');
      if (session.session.recoveryRequired || !actor) {
        return { alias: session.user.name, recoveryRequired: true, twoFactorEnabled: session.user.twoFactorEnabled, emailVerified: session.user.emailVerified };
      }
      const [phone, profile, unread, email] = await Promise.all([
        phoneStatus(actor.id), readProfile(actor.id),
        ctx.db.select({ n: sql<number>`count(*)::int` }).from(notifications).where(and(eq(notifications.userId, actor.id), isNull(notifications.readAt))),
        maskedEmail(actor.id),
      ]);
      const { rows: [role] } = await vault.query<{ role: string }>('SELECT role FROM identity_vault.staff_roles WHERE user_id = $1', [actor.id]);
      return {
        persona: { publicId: actor.publicId, alias: actor.alias, avatarSeed: actor.avatarSeed, avatarColor: actor.avatarColor },
        alias: actor.alias, email,
        emailVerified: actor.emailVerified, phone, profile, level: actor.level,
        twoFactorEnabled: session.user.twoFactorEnabled, recoveryRequired: false,
        staffRole: actor.staffRole, pendingStaffRole: !actor.staffRole && role ? role.role : null,
        suspended: actor.suspended, unreadNotifications: unread[0].n,
        checklist: { email: actor.emailVerified, phone: phone.verified, profile: !!profile },
      };
    },

    async saveProfile(actorInput: Actor | null, body: unknown) {
      if (!actorInput) throw new AppError(401, 'AUTH_REQUIRED');
      const actor = actorInput;
      const profile = parse(profileInput, body);
      const clean: PrivateProfile = { ...profile, city: profile.city || null, occupation: profile.occupation || null, about: profile.about || null };
      await vault.query(`INSERT INTO identity_vault.profiles (user_id, ciphertext, completed_at, updated_at) VALUES ($1, $2, now(), now())
        ON CONFLICT (user_id) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, updated_at = now()`, [actor.id, seal(actor.id, clean)]);
      return { profile: clean };
    },

    async updatePersona(actorInput: Actor | null, body: unknown) {
      if (!actorInput) throw new AppError(401, 'AUTH_REQUIRED');
      const actor = actorInput;
      const input = parse(z.object({
        alias: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{2,29}$/, 'Alias 3–30 karakter: huruf kecil, angka, - atau _.').optional(),
        avatarSeed: z.string().regex(/^[a-z0-9]{4,16}$/).optional(),
        avatarColor: z.enum(avatarColors).optional(),
      }).strict(), body);
      if (input.alias && reservedAlias.test(input.alias)) throw new AppError(422, 'INVALID_REQUEST', { fieldErrors: { alias: 'Alias ini tidak tersedia.' } });
      try {
        await vault.query(`UPDATE identity_vault.users SET name = COALESCE($2, name), avatar_seed = COALESCE($3, avatar_seed),
          avatar_color = COALESCE($4, avatar_color), updated_at = now() WHERE id = $1`, [actor.id, input.alias ?? null, input.avatarSeed ?? null, input.avatarColor ?? null]);
      } catch (error) {
        if ((error as { code?: string }).code === '23505') throw new AppError(409, 'INVALID_REQUEST', { fieldErrors: { alias: 'Alias sudah dipakai.' } });
        throw error;
      }
      if (input.alias && input.alias !== actor.alias) await audit(ctx.db, actor.id, 'ALIAS_CHANGED', 'USER', actor.publicId, null, { from: actor.alias, to: input.alias });
      return { ok: true };
    },

    /** Super Admin opens the private identity behind a persona: re-auth with password + TOTP, purpose logged. */
    async identity(actorInput: Actor | null, headers: IncomingHttpHeaders, publicId: string, body: unknown) {
      const actor = need(actorInput, 'super');
      const input = parse(z.object({
        purpose: identityPurpose,
        detail: z.string().trim().min(10, 'Jelaskan konteksnya minimal 10 karakter.').max(500),
        password: z.string().min(1).max(128), totp: z.string().regex(/^\d{6}$/, 'Kode 6 digit.'),
      }).strict(), body);
      const target = await ctx.actors.userByPublicId(parse(z.uuid(), publicId));
      if (!target) throw new AppError(404, 'USER_NOT_FOUND');
      await reauth(actor, headers, input.password, input.totp);
      const client = await vault.connect();
      try {
        await client.query('BEGIN');
        const { rows: [record] } = await client.query<{ email: string; emailCiphertext: string }>(
          'SELECT email, email_ciphertext AS "emailCiphertext" FROM identity_vault.users WHERE id = $1', [target.id]);
        const { rows: [phone] } = await client.query<{ ciphertext: string }>('SELECT ciphertext FROM identity_vault.verified_phones WHERE user_id = $1', [target.id]);
        const { rows: [profile] } = await client.query<{ ciphertext: string }>('SELECT ciphertext FROM identity_vault.profiles WHERE user_id = $1', [target.id]);
        await client.query('INSERT INTO identity_vault.identity_access_logs (id, actor_id, target_id, purpose, reauth_at) VALUES ($1, $2, $3, $4, now())',
          [v7(), actor.id, target.id, input.purpose]);
        await client.query('COMMIT');
        await audit(ctx.db, actor.id, 'IDENTITY_ACCESSED', 'USER', target.publicId, input.detail, { purpose: input.purpose });
        return {
          persona: { publicId: target.publicId, alias: target.alias },
          email: auth.identity.open('auth-email:' + record.email, record.emailCiphertext),
          phone: phone ? auth.identity.open('verified-phone:' + target.id, phone.ciphertext) : null,
          profile: profile ? open(target.id, profile.ciphertext) : null,
        };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally { client.release(); }
    },

    /** Staff: browse every account with filters. Super Admins with an active unlock also see real identity data (each target logged once per unlock). */
    async directory(actorInput: Actor | null, query: unknown) {
      const actor = need(actorInput, 'staff');
      const input = parse(directoryQuery, query);
      const { rows: blockedRows } = await ctx.app.query<{ userId: string; reason: string }>(
        'SELECT user_id AS "userId", reason FROM public.suspensions WHERE until IS NULL OR until > now()');
      const blocked = new Map(blockedRows.map(row => [row.userId, row.reason]));
      const where: string[] = [];
      const args: unknown[] = [];
      const arg = (value: unknown) => { args.push(value); return '$' + args.length; };
      if (input.q) where.push(`u.name LIKE ${arg('%' + input.q.toLowerCase().replace(/[%_\\]/g, m => '\\' + m) + '%')}`);
      if (input.role === 'STAFF') where.push('s.role IS NOT NULL');
      else if (input.role === 'NONE') where.push('s.role IS NULL');
      else if (input.role !== 'ANY') where.push(`s.role = ${arg(input.role)}`);
      const verified = 'u.email_verified AND p.user_id IS NOT NULL AND pr.user_id IS NOT NULL';
      if (input.level === 'VERIFIED') where.push(verified);
      else if (input.level === 'MEMBER') where.push(`u.email_verified AND NOT (${verified})`);
      else if (input.level === 'UNVERIFIED_EMAIL') where.push('NOT u.email_verified');
      if (input.status !== 'ANY') where.push(`${input.status === 'SUSPENDED' ? '' : 'NOT '}(u.id = ANY(${arg([...blocked.keys()])}::uuid[]))`);
      const from = `FROM identity_vault.users u
        LEFT JOIN identity_vault.staff_roles s ON s.user_id = u.id
        LEFT JOIN identity_vault.verified_phones p ON p.user_id = u.id
        LEFT JOIN identity_vault.profiles pr ON pr.user_id = u.id`;
      const filter = where.length ? 'WHERE ' + where.join(' AND ') : '';
      const { rows: [{ total }] } = await vault.query<{ total: number }>(`SELECT count(*)::int AS total ${from} ${filter}`, args);
      const p = paging(input);
      const page = p.cursor ? `${filter ? filter + ' AND' : 'WHERE'} u.id < ${arg(p.cursor)}` : filter;
      const { rows } = await vault.query<{
        id: string; publicId: string; alias: string; avatarSeed: string; avatarColor: string; createdAt: Date; role: string | null;
        mfa: boolean; emailVerified: boolean; phoneVerified: boolean; profileComplete: boolean;
        email: string; emailCiphertext: string; phoneCiphertext: string | null; profileCiphertext: string | null;
      }>(`SELECT u.id, u.public_id AS "publicId", u.name AS alias, u.avatar_seed AS "avatarSeed", u.avatar_color AS "avatarColor",
          u.created_at AS "createdAt", s.role, u.two_factor_enabled AS mfa, u.email_verified AS "emailVerified",
          (p.user_id IS NOT NULL) AS "phoneVerified", (pr.user_id IS NOT NULL) AS "profileComplete",
          u.email, u.email_ciphertext AS "emailCiphertext", p.ciphertext AS "phoneCiphertext", pr.ciphertext AS "profileCiphertext"
        ${from} ${page} ORDER BY u.id DESC LIMIT ${Number(p.pageSize) + 1} OFFSET ${Number(p.offset)}`, args);
      const items = rows.slice(0, p.pageSize);
      const unlock = await unlockOf(actor);
      if (unlock && items.length) {
        const key = unlockKey(actor.sessionId) + ':logged';
        const pipeline = redis.multi();
        for (const row of items) pipeline.sadd(key, row.id);
        pipeline.expireat(key, Math.ceil(new Date(unlock.until).getTime() / 1000));
        const added = (await pipeline.exec())?.slice(0, items.length).map(([, n]) => n === 1) ?? [];
        const fresh = items.filter((_, index) => added[index]);
        if (fresh.length) {
          await vault.query(`INSERT INTO identity_vault.identity_access_logs (id, actor_id, target_id, purpose, reauth_at)
            SELECT unnest($1::uuid[]), $2, unnest($3::uuid[]), $4, $5`, [fresh.map(() => v7()), actor.id, fresh.map(row => row.id), unlock.purpose, unlock.at]);
        }
      }
      return {
        total, page: p.page, pageSize: p.pageSize, nextCursor: rows.length > p.pageSize ? items.at(-1)!.id : null,
        unlock: unlock ? { purpose: unlock.purpose, expiresAt: unlock.until } : null,
        items: items.map(row => ({
          publicId: row.publicId, alias: row.alias, avatarSeed: row.avatarSeed, avatarColor: row.avatarColor,
          createdAt: row.createdAt.toISOString(), role: row.role, mfa: row.mfa,
          emailVerified: row.emailVerified, phoneVerified: row.phoneVerified, profileComplete: row.profileComplete,
          level: row.emailVerified && row.phoneVerified && row.profileComplete ? 'VERIFIED' : 'MEMBER',
          suspended: blocked.get(row.id) ?? null,
          identity: unlock ? {
            email: auth.identity.open('auth-email:' + row.email, row.emailCiphertext),
            phone: row.phoneCiphertext ? auth.identity.open('verified-phone:' + row.id, row.phoneCiphertext) : null,
            profile: row.profileCiphertext ? open(row.id, row.profileCiphertext) : null,
          } : undefined,
        })),
      };
    },

    async identityUnlock(actorInput: Actor | null) {
      const actor = need(actorInput, 'super');
      const unlock = await unlockOf(actor);
      return { unlock: unlock ? { purpose: unlock.purpose, expiresAt: unlock.until } : null };
    },

    /** Super Admin re-authenticates once to show real identity data in the directory for a limited time. */
    async unlockIdentity(actorInput: Actor | null, headers: IncomingHttpHeaders, body: unknown) {
      const actor = need(actorInput, 'super');
      const input = parse(z.object({
        purpose: identityPurpose,
        detail: z.string().trim().min(10, 'Jelaskan konteksnya minimal 10 karakter.').max(500),
        password: z.string().min(1).max(128), totp: z.string().regex(/^\d{6}$/, 'Kode 6 digit.'),
      }).strict(), body);
      await reauth(actor, headers, input.password, input.totp);
      const now = new Date();
      const unlock: Unlock = { purpose: input.purpose, at: now.toISOString(), until: new Date(now.getTime() + identityUnlockSeconds * 1000).toISOString() };
      await redis.multi().set(unlockKey(actor.sessionId), JSON.stringify(unlock), 'EX', identityUnlockSeconds)
        .del(unlockKey(actor.sessionId) + ':logged').exec();
      await audit(ctx.db, actor.id, 'IDENTITY_UNLOCKED', 'USER', actor.publicId, input.detail, { purpose: input.purpose, minutes: identityUnlockSeconds / 60 });
      return { unlock: { purpose: unlock.purpose, expiresAt: unlock.until } };
    },

    async lockIdentity(actorInput: Actor | null) {
      const actor = need(actorInput, 'super');
      await redis.del(unlockKey(actor.sessionId), unlockKey(actor.sessionId) + ':logged');
      return { unlock: null };
    },

    /** Super Admin: everyone holding a staff role. */
    async staff(actorInput: Actor | null) {
      need(actorInput, 'super');
      const { rows } = await vault.query<{ publicId: string; alias: string; avatarSeed: string; avatarColor: string; role: string; mfa: boolean }>(
        `SELECT u.public_id AS "publicId", u.name AS alias, u.avatar_seed AS "avatarSeed", u.avatar_color AS "avatarColor",
                s.role, u.two_factor_enabled AS mfa
         FROM identity_vault.staff_roles s JOIN identity_vault.users u ON u.id = s.user_id
         ORDER BY s.role = 'SUPER_ADMIN' DESC, u.name`);
      return { items: rows };
    },

    /** Super Admin grants, changes or removes another account's staff role (re-auth, reason, audited, user notified). */
    async setStaffRole(actorInput: Actor | null, headers: IncomingHttpHeaders, publicId: string, body: unknown) {
      const actor = need(actorInput, 'super');
      const input = parse(z.object({
        role: z.enum(['MODERATOR', 'SUPER_ADMIN', 'NONE']),
        reason: z.string().trim().min(5, 'Tulis alasan minimal 5 karakter.').max(300),
        password: z.string().min(1).max(128), totp: z.string().regex(/^\d{6}$/, 'Kode 6 digit.'),
      }).strict(), body);
      const target = await ctx.actors.userByPublicId(parse(z.uuid(), publicId));
      if (!target) throw new AppError(404, 'USER_NOT_FOUND');
      // Nobody edits their own role, so the last Super Admin can never lock everyone out.
      if (target.id === actor.id) throw new AppError(409, 'OWN_ROLE_LOCKED');
      await reauth(actor, headers, input.password, input.totp);
      const { rows: [current] } = await vault.query<{ role: string; mfa: boolean }>(
        `SELECT s.role, u.two_factor_enabled AS mfa FROM identity_vault.users u
         LEFT JOIN identity_vault.staff_roles s ON s.user_id = u.id WHERE u.id = $1`, [target.id]);
      const from = current?.role ?? 'NONE';
      if (from !== input.role) {
        if (input.role === 'NONE') await vault.query('DELETE FROM identity_vault.staff_roles WHERE user_id = $1', [target.id]);
        else await vault.query(`INSERT INTO identity_vault.staff_roles (user_id, role) VALUES ($1, $2)
          ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role`, [target.id, input.role]);
        await audit(ctx.db, actor.id, 'STAFF_ROLE_CHANGED', 'USER', target.publicId, input.reason, { from, to: input.role });
        const label = { MODERATOR: 'Moderator', SUPER_ADMIN: 'Super Admin', NONE: '' }[input.role];
        await notify(ctx.db, target.id, 'STAFF_ROLE', input.role === 'NONE' ? 'Peran staf dicabut' : `Kamu sekarang ${label}`,
          input.role === 'NONE' ? 'Akses moderasi akunmu sudah dicabut.'
            : current?.mfa ? 'Menu Moderasi sudah tersedia di akunmu.' : 'Aktifkan autentikasi dua faktor di Akun → Keamanan agar akses moderasi aktif.');
      }
      return { role: input.role, mfa: !!current?.mfa };
    },
  };
}
