import { fromNodeHeaders } from 'better-auth/node';
import type { IncomingHttpHeaders } from 'node:http';
import type { Pool } from 'pg';
import type { createAccountAuth } from '../auth';
import { AppError } from './errors';

export type Persona = { publicId: string; alias: string; avatarSeed: string; avatarColor: string };
export type Actor = Persona & {
  id: string;
  sessionId: string;
  emailVerified: boolean;
  phoneVerified: boolean;
  profileComplete: boolean;
  /** Staff role only counts once MFA is active on a normal (non-recovery) session. */
  staffRole: 'MODERATOR' | 'SUPER_ADMIN' | null;
  suspended: { reason: string; until: string | null } | null;
  level: 'MEMBER' | 'VERIFIED';
};

type Auth = ReturnType<typeof createAccountAuth>['auth'];

export function createActors(auth: Auth, vault: Pool, app: Pool) {
  async function identify(headers: IncomingHttpHeaders): Promise<Actor | null> {
    if (!headers.cookie) return null;
    const current = await auth.api.getSession({ headers: fromNodeHeaders(headers), query: { disableCookieCache: true } });
    if (!current || current.session.recoveryRequired) return null;
    const { rows: [row] } = await vault.query<{
      publicId: string; alias: string; avatarSeed: string; avatarColor: string; emailVerified: boolean;
      phoneVerified: boolean; profileComplete: boolean; role: string | null; mfa: boolean;
    }>(`SELECT u.public_id AS "publicId", u.name AS alias, u.avatar_seed AS "avatarSeed", u.avatar_color AS "avatarColor",
        u.email_verified AS "emailVerified", (p.user_id IS NOT NULL) AS "phoneVerified", (pr.user_id IS NOT NULL) AS "profileComplete",
        s.role, u.two_factor_enabled AS mfa
      FROM identity_vault.users u
      LEFT JOIN identity_vault.verified_phones p ON p.user_id = u.id
      LEFT JOIN identity_vault.profiles pr ON pr.user_id = u.id
      LEFT JOIN identity_vault.staff_roles s ON s.user_id = u.id
      WHERE u.id = $1`, [current.user.id]);
    if (!row) return null;
    const { rows: [suspension] } = await app.query<{ reason: string; until: Date | null }>(
      'SELECT reason, until FROM public.suspensions WHERE user_id = $1 AND (until IS NULL OR until > now())', [current.user.id]);
    const staffRole = row.mfa && (row.role === 'MODERATOR' || row.role === 'SUPER_ADMIN') ? row.role : null;
    return {
      id: current.user.id, sessionId: current.session.id,
      publicId: row.publicId, alias: row.alias, avatarSeed: row.avatarSeed, avatarColor: row.avatarColor,
      emailVerified: row.emailVerified, phoneVerified: row.phoneVerified, profileComplete: row.profileComplete,
      staffRole, suspended: suspension ? { reason: suspension.reason, until: suspension.until?.toISOString() ?? null } : null,
      level: row.emailVerified && row.phoneVerified && row.profileComplete ? 'VERIFIED' : 'MEMBER',
    };
  }

  async function personas(ids: Iterable<string>) {
    const list = [...new Set(ids)];
    const map = new Map<string, Persona>();
    if (!list.length) return map;
    const { rows } = await vault.query<Persona & { id: string }>(
      `SELECT id, public_id AS "publicId", name AS alias, avatar_seed AS "avatarSeed", avatar_color AS "avatarColor"
       FROM identity_vault.users WHERE id = ANY($1::uuid[])`, [list]);
    for (const { id, ...persona } of rows) map.set(id, persona);
    if (list.includes(SOURCE_AUTHOR)) map.set(SOURCE_AUTHOR, sourcePersona);
    return map;
  }

  async function userByPublicId(publicId: string) {
    const { rows: [row] } = await vault.query<{ id: string } & Persona>(
      `SELECT id, public_id AS "publicId", name AS alias, avatar_seed AS "avatarSeed", avatar_color AS "avatarColor"
       FROM identity_vault.users WHERE public_id = $1 AND email_verified`, [publicId]);
    return row;
  }

  return { identify, personas, userByPublicId };
}
export type Actors = ReturnType<typeof createActors>;

export const unknownPersona: Persona = { publicId: '00000000-0000-4000-8000-000000000000', alias: 'akun-dihapus', avatarSeed: '0', avatarColor: 'slate' };

/** Author of every public-source room and its seed information: the case belongs to no member. */
export const SOURCE_AUTHOR = '00000000-0000-4000-8000-000000000001';
export const sourcePersona: Persona = { publicId: SOURCE_AUTHOR, alias: 'sumber-publik', avatarSeed: 'sumber-publik', avatarColor: 'slate' };

/** Requirement gates used by every mutating route. */
export function need(actor: Actor | null, requirement: 'member' | 'verified' | 'staff' | 'super'): Actor {
  if (!actor) throw new AppError(401, 'AUTH_REQUIRED');
  if (requirement === 'staff' || requirement === 'super') {
    if (!actor.staffRole || (requirement === 'super' && actor.staffRole !== 'SUPER_ADMIN')) throw new AppError(403, 'STAFF_ONLY');
    return actor;
  }
  if (actor.suspended) throw new AppError(403, 'ACCOUNT_SUSPENDED', { until: actor.suspended.until });
  if (!actor.emailVerified) throw new AppError(403, 'EMAIL_VERIFICATION_REQUIRED');
  if (requirement === 'verified' && actor.level !== 'VERIFIED') {
    throw new AppError(403, 'FULL_VERIFICATION_REQUIRED', {
      missing: [!actor.phoneVerified && 'PHONE', !actor.profileComplete && 'PROFILE'].filter(Boolean),
    });
  }
  return actor;
}
