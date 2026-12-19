import { createSecretKey } from 'node:crypto';
import { APIError, betterAuth } from 'better-auth';
import { drizzleAdapter } from '@better-auth/drizzle-adapter';
import { and, eq, ne } from 'drizzle-orm';
import { createAuthMiddleware } from 'better-auth/api';
import type { authRateLimitStorage } from './core/rate-limit';
import { twoFactor as mfa } from 'better-auth/plugins/two-factor';
import { toNodeHandler } from 'better-auth/node';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { v7 } from 'uuid';
import { session, tables, twoFactor, user } from './auth-schema';
import { withEmailVault } from './auth-email-vault';
import { createIdentityCrypto } from './identity-crypto';
import { emailLinkMinutes } from './email/templates';
import { passwordHashing } from './password';

export type AuthMail = { to: string; kind: 'verify' | 'reset' | 'change' | 'changed'; url: string; deliveryId?: string };

export const reservedAlias = /^(admin|administrator|moderator|mod|staff|staf|support|scamtracker|sistem|system|polisi|official|resmi|sumber)([0-9_-].*)?$/i;

export function createAccountAuth(pool: Pool, settings: {
  origin: string;
  secret: string;
  emailEncryptionKey: string;
  emailLookupKey: string;
  sendEmail(message: AuthMail): Promise<void>;
  /** Shared rate-limit storage; without it Better Auth counts in process memory. */
  rateLimitStorage?: ReturnType<typeof authRateLimitStorage>;
}) {
  const identity = createIdentityCrypto(
    createSecretKey(Buffer.from(settings.emailEncryptionKey, 'hex')),
    createSecretKey(Buffer.from(settings.emailLookupKey, 'hex')),
  );
  const db = drizzle(pool);
  const auth = betterAuth({
    secret: settings.secret,
    baseURL: settings.origin,
    logger: { disabled: true },
    database: withEmailVault(drizzleAdapter(db, {
      provider: 'pg', schema: tables, transaction: true,
    }), identity),
    // Nginx replaces X-Forwarded-For with the single real client address, so it is the only header trusted here.
    advanced: { database: { generateId: () => v7() }, ipAddress: { ipAddressHeaders: ['x-forwarded-for'] } },
    rateLimit: settings.rateLimitStorage ? { customStorage: settings.rateLimitStorage } : undefined,
    databaseHooks: {
      user: {
        create: {
          before: async user => {
            const name = user.name.trim().toLowerCase();
            if (!/^[a-z0-9][a-z0-9_-]{2,29}$/.test(name) || reservedAlias.test(name)) {
              throw new APIError('BAD_REQUEST', { code: 'INVALID_ALIAS', message: 'Alias tidak tersedia.' });
            }
            return { data: { ...user, name } };
          },
        },
      },
    },
    disabledPaths: ['/update-user', '/delete-user', '/change-email', '/two-factor/disable', '/totp/generate', '/change-password'],
    plugins: [mfa({ issuer: 'ScamTracker', backupCodeOptions: { storeBackupCodes: 'encrypted' } })],
    hooks: {
      before: createAuthMiddleware(async ctx => {
        if (ctx.path.startsWith('/two-factor/') && (ctx.body?.trustDevice || ctx.body?.disableSession)) {
          throw new APIError('BAD_REQUEST', { code: 'UNSUPPORTED_MFA_MODE' });
        }
      }),
      after: createAuthMiddleware(async ctx => {
        if (ctx.path !== '/two-factor/verify-backup-code') return;
        const recovered = ctx.context.newSession;
        if (!recovered) return;
        await db.transaction(async tx => {
          await tx.update(user).set({ twoFactorEnabled: false }).where(eq(user.id, recovered.user.id));
          await tx.update(session).set({ recoveryRequired: true }).where(eq(session.id, recovered.session.id));
          await tx.delete(twoFactor).where(eq(twoFactor.userId, recovered.user.id));
          await tx.delete(session).where(and(eq(session.userId, recovered.user.id), ne(session.id, recovered.session.id)));
        });
      }),
    },
    user: { additionalFields: { emailCiphertext: { type: 'string', input: false, returned: false, required: false } } },
    verification: { storeIdentifier: 'hashed' },
    session: { additionalFields: { recoveryRequired: { type: 'boolean', input: false, required: false, defaultValue: false } } },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
      maxPasswordLength: 128,
      password: passwordHashing,
      requireEmailVerification: true,
      revokeSessionsOnPasswordReset: true,
      resetPasswordTokenExpiresIn: emailLinkMinutes.reset * 60,
      sendResetPassword: async ({ user, url }) => settings.sendEmail({ to: user.email, kind: 'reset', url }),
    },
    emailVerification: {
      sendOnSignUp: true,
      expiresIn: emailLinkMinutes.verify * 60,
      sendVerificationEmail: async ({ user, url }) => settings.sendEmail({ to: user.email, kind: 'verify', url }),
    },
  });
  return { auth, identity, handler: toNodeHandler(auth) };
}
