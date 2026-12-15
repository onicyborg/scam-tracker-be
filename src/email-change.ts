import { createHash, randomBytes } from 'node:crypto';
import { and, asc, eq, lte, ne } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { account, emailChanges, emailNotices, session, user } from './auth-schema';
import type { AuthMail } from './auth';
import type { createIdentityCrypto } from './identity-crypto';
import { v7 } from 'uuid';
import { emailLinkMinutes } from './email/templates';
import { passwordHashing } from './password';

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export class EmailChangeError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export function createEmailChange(pool: Pool, settings: {
  origin: string;
  identity: ReturnType<typeof createIdentityCrypto>;
  sendEmail(message: AuthMail): Promise<void>;
  now?: () => Date;
}) {
  const db = drizzle(pool);
  const now = settings.now ?? (() => new Date());

  async function start(userId: string, sessionId: string, input: string, password: string) {
    const email = input.trim().toLowerCase();
    const [credential] = await db.select({ hash: account.password }).from(account).where(and(
      eq(account.userId, userId), eq(account.providerId, 'credential'),
    ));
    if (!credential?.hash || !await passwordHashing.verify({ hash: credential.hash, password })) {
      throw new EmailChangeError(403, 'REAUTH_REQUIRED');
    }
    const [current] = await db.select().from(user).where(eq(user.id, userId));
    if (!current || current.email === settings.identity.lookup('email', email)) {
      throw new EmailChangeError(409, 'EMAIL_UNAVAILABLE');
    }
    const token = randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const data = {
      sessionId, tokenHash, originalLookup: current.email,
      ciphertext: settings.identity.seal('email-change:' + tokenHash, email),
      expiresAt: new Date(now().getTime() + emailLinkMinutes.change * 60_000),
    };
    await db.insert(emailChanges).values({ userId, ...data }).onConflictDoUpdate({ target: emailChanges.userId, set: data });
    const url = new URL('/verifikasi-email', settings.origin);
    url.searchParams.set('change', token);
    await settings.sendEmail({ to: email, kind: 'change', url: url.toString() });
  }

  async function confirm(token: string) {
    const tokenHash = hashToken(token);
    try {
      await db.transaction(async tx => {
        const [pending] = await tx.select().from(emailChanges).where(eq(emailChanges.tokenHash, tokenHash)).for('update');
        if (!pending || pending.expiresAt <= now()) throw new EmailChangeError(422, 'EMAIL_LINK_INVALID');
        const [current] = await tx.select().from(user).where(eq(user.id, pending.userId)).for('update');
        if (!current || current.email !== pending.originalLookup) throw new EmailChangeError(422, 'EMAIL_LINK_INVALID');
        const original = settings.identity.open('auth-email:' + current.email, current.emailCiphertext);
        const destination = settings.identity.open('email-change:' + tokenHash, pending.ciphertext);
        const index = settings.identity.lookup('email', destination);
        await tx.update(user).set({
          email: index, emailCiphertext: settings.identity.seal('auth-email:' + index, destination),
          emailVerified: true, updatedAt: now(),
        }).where(eq(user.id, pending.userId));
        await tx.delete(session).where(and(eq(session.userId, pending.userId), ne(session.id, pending.sessionId)));
        await tx.delete(emailChanges).where(eq(emailChanges.tokenHash, tokenHash));
        const id = v7();
        await tx.insert(emailNotices).values({
          id, ciphertext: settings.identity.seal('email-notice:' + id, original),
        });
      });
    } catch (error) {
      if (error && typeof error === 'object' && 'cause' in error &&
          (error.cause as { code?: string })?.code === '23505') throw new EmailChangeError(409, 'EMAIL_UNAVAILABLE');
      throw error;
    }
  }

  async function deliverNotice() {
    return db.transaction(async tx => {
      const [notice] = await tx.select().from(emailNotices).where(lte(emailNotices.nextAttempt, now()))
        .orderBy(asc(emailNotices.nextAttempt)).limit(1).for('update', { skipLocked: true });
      if (!notice) return;
      try {
        await settings.sendEmail({
          to: settings.identity.open('email-notice:' + notice.id, notice.ciphertext),
          kind: 'changed', url: settings.origin, deliveryId: notice.id,
        });
        await tx.delete(emailNotices).where(eq(emailNotices.id, notice.id));
      } catch {
        const delay = Math.min(3600, 60 * 2 ** Math.min(notice.attempts, 6));
        await tx.update(emailNotices).set({
          attempts: notice.attempts + 1, nextAttempt: new Date(now().getTime() + delay * 1000),
        }).where(eq(emailNotices.id, notice.id));
      }
    });
  }

  return { start, confirm, deliverNotice };
}
