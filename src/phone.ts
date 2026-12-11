import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { and, eq, ne, or } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { v7 } from 'uuid';
import { phoneChallenges, phones, session, user } from './auth-schema';
import type { createIdentityCrypto } from './identity-crypto';
import type { SendPhoneCode } from './phone-delivery';

const lifetimeMs = 5 * 60_000;
type Challenge = typeof phoneChallenges.$inferSelect;

export function normalizePhone(input: string) {
  const compact = input.trim().replace(/[ ()-]/g, '');
  const phone = compact.startsWith('0') ? '+62' + compact.slice(1) :
    compact.startsWith('62') ? '+' + compact : compact;
  return /^\+628[1-9][0-9]{6,10}$/.test(phone) ? phone : undefined;
}

export class PhoneError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export function createPhoneVerification(pool: Pool, settings: {
  identity: ReturnType<typeof createIdentityCrypto>;
  secret: string;
  reserve(keys: string[]): Promise<boolean>;
  send: SendPhoneCode;
  now?: () => Date;
}) {
  const db = drizzle(pool);
  const now = settings.now ?? (() => new Date());
  const codeHash = (challenge: Pick<Challenge, 'id' | 'userId' | 'lookup'>, code: string) =>
    createHmac('sha256', settings.secret).update(
      [challenge.id, challenge.userId, challenge.lookup, code].join(':'),
    ).digest('hex');

  async function issue(userId: string, ip: string, key: string, input: string) {
    const phone = normalizePhone(input);
    if (!phone) throw new PhoneError(422, 'INVALID_PHONE');
    const lookup = settings.identity.lookup('phone', phone);
    const reservation = await db.transaction(async tx => {
      await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for('update');
      const [prior] = await tx.select().from(phoneChallenges).where(
        and(eq(phoneChallenges.userId, userId), eq(phoneChallenges.idempotencyKey, key)),
      );
      if (prior) {
        if (prior.lookup !== lookup) throw new PhoneError(409, 'IDEMPOTENCY_CONFLICT');
        return { prior };
      }
      const limits = ['user:' + userId, 'phone:' + lookup, 'ip:' + settings.identity.lookup('phone', ip)];
      let reserved: boolean;
      try { reserved = await settings.reserve(limits); }
      catch { throw new PhoneError(503, 'VERIFICATION_UNAVAILABLE'); }
      if (!reserved) throw new PhoneError(429, 'OTP_COOLDOWN');
      await tx.update(phoneChallenges).set({ status: 'superseded' }).where(and(
        eq(phoneChallenges.userId, userId),
        or(eq(phoneChallenges.status, 'pending'), eq(phoneChallenges.status, 'active')),
      ));
      const id = v7();
      const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
      const expiresAt = new Date(now().getTime() + lifetimeMs);
      await tx.insert(phoneChallenges).values({
        id, userId, lookup, idempotencyKey: key, expiresAt, status: 'pending',
        ciphertext: settings.identity.seal('phone-challenge:' + id, phone),
        codeHash: codeHash({ id, userId, lookup }, code),
      });
      return { id, code, expiresAt };
    });
    if (reservation.prior) {
      const { status, id, expiresAt } = reservation.prior;
      if (status === 'active' && expiresAt > now()) return { challengeId: id, expiresAt };
      if (status === 'failed' || status === 'uncertain') {
        throw new PhoneError(503, status === 'failed' ? 'OTP_DELIVERY_FAILED' : 'OTP_DELIVERY_UNCERTAIN');
      }
      throw new PhoneError(409, 'OTP_CHALLENGE_UNAVAILABLE');
    }
    const { id, code, expiresAt } = reservation;
    const result = await settings.send(phone, code).catch(() => ({ status: 'uncertain' } as const));
    const status = expiresAt <= now() ? 'expired' : result.status;
    const update = await db.update(phoneChallenges).set({
      status, providerMessageId: result.status === 'active' ? result.messageId : undefined,
    }).where(and(eq(phoneChallenges.id, id), eq(phoneChallenges.status, 'pending'))).returning({ id: phoneChallenges.id });
    if (!update.length || status === 'expired') throw new PhoneError(409, 'OTP_CHALLENGE_UNAVAILABLE');
    if (status !== 'active') throw new PhoneError(503, status === 'failed' ? 'OTP_DELIVERY_FAILED' : 'OTP_DELIVERY_UNCERTAIN');
    return { challengeId: id, expiresAt };
  }

  async function verify(userId: string, sessionId: string, challengeId: string, code: string) {
    try {
      const valid = await db.transaction(async tx => {
        await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for('update');
        const [activeSession] = await tx.select({ id: session.id }).from(session).where(and(
          eq(session.id, sessionId), eq(session.userId, userId),
        )).for('update');
        if (!activeSession) throw new PhoneError(401, 'AUTH_REQUIRED');
        const [challenge] = await tx.select().from(phoneChallenges).where(and(
          eq(phoneChallenges.id, challengeId), eq(phoneChallenges.userId, userId),
        )).for('update');
        if (!challenge || challenge.status !== 'active' || challenge.expiresAt <= now() || challenge.attempts <= 0) return false;
        if (!timingSafeEqual(Buffer.from(challenge.codeHash, 'hex'), Buffer.from(codeHash(challenge, code), 'hex'))) {
          await tx.update(phoneChallenges).set({ attempts: challenge.attempts - 1 }).where(eq(phoneChallenges.id, challengeId));
          return false;
        }
        const [current] = await tx.select({ lookup: phones.lookup }).from(phones).where(eq(phones.userId, userId));
        const phone = settings.identity.open('phone-challenge:' + challengeId, challenge.ciphertext);
        const data = {
          lookup: challenge.lookup,
          ciphertext: settings.identity.seal('verified-phone:' + userId, phone),
          verifiedAt: now(),
        };
        await tx.insert(phones).values({ userId, ...data }).onConflictDoUpdate({ target: phones.userId, set: data });
        await tx.update(phoneChallenges).set({ status: 'consumed' }).where(eq(phoneChallenges.id, challengeId));
        if (current && current.lookup !== challenge.lookup) {
          await tx.delete(session).where(and(eq(session.userId, userId), ne(session.id, sessionId)));
        }
        return true;
      });
      if (!valid) throw new PhoneError(422, 'INVALID_OTP');
    } catch (error) {
      if (error && typeof error === 'object' && 'cause' in error &&
          (error.cause as { code?: string })?.code === '23505') throw new PhoneError(409, 'PHONE_UNAVAILABLE');
      throw error;
    }
  }

  async function status(userId: string) {
    const [record] = await db.select({ ciphertext: phones.ciphertext }).from(phones).where(eq(phones.userId, userId));
    if (!record) return { verified: false, masked: null };
    const value = settings.identity.open('verified-phone:' + userId, record.ciphertext);
    return { verified: true, masked: '+62••••' + value.slice(-4) };
  }

  return { issue, verify, status };
}
