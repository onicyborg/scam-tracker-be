import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { Request } from 'express';
import type { AuthMail } from '../auth';
import { ReportError } from '../reports/service';
import type { Claimant } from './disputes';

const reserveScript = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], 60) end
return count <= tonumber(ARGV[1]) and 1 or 0
`;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const guestCookie = 'scamtracker_dispute';

export function operationsAccess(redis: Redis, key: Buffer, origin: string, sendEmail: (mail: AuthMail) => Promise<void>, turnstile?: string) {
  const keyed = (value: string) => createHmac('sha256', key).update(value).digest('hex');
  async function verifyTurnstile(action: string, token?: string) {
    if (!turnstile) return;
    if (!token) throw new ReportError(422, 'CHALLENGE_REQUIRED');
    let verdict: { success?: boolean; hostname?: string; action?: string } | null;
    try {
      const result = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST', body: new URLSearchParams({ secret: turnstile, response: token }),
        signal: AbortSignal.timeout(5000), redirect: 'error',
      });
      if (!result.ok) throw new Error('Siteverify response unavailable');
      verdict = await result.json();
    } catch {
      throw new ReportError(503, 'CHALLENGE_UNAVAILABLE');
    }
    if (!verdict?.success || verdict.hostname !== new URL(origin).hostname || verdict.action !== action) {
      throw new ReportError(422, 'CHALLENGE_REQUIRED');
    }
  }
  return {
    verifyTurnstile,
    async reserve(scope: string, value: string, maximum: number) {
      let allowed;
      try {
        allowed = await redis.eval(reserveScript, 1, 'operations:' + scope + ':' + keyed(value), maximum);
      } catch {
        throw new ReportError(503, 'RATE_LIMIT_UNAVAILABLE');
      }
      if (allowed !== 1) throw new ReportError(429, 'RATE_LIMITED');
    },
    async challenge(email: string, publication: string) {
      const address = email.trim().toLowerCase();
      const hash = keyed('guest-claimant:' + address);
      const id = hash.slice(0, 8) + '-' + hash.slice(8, 12) + '-8' + hash.slice(13, 16) + '-8' + hash.slice(17, 20) + '-' + hash.slice(20, 32);
      const code = randomBytes(32).toString('base64url');
      await redis.set('operations:challenge:' + digest(code), JSON.stringify({ id, publication }), 'EX', 900);
      const url = new URL('/sanggah', origin);
      url.hash = 'token=' + code;
      await sendEmail({ to: address, kind: 'dispute', url: url.toString(), deliveryId: 'dispute-' + digest(code) });
    },
    async exchange(code: string) {
      const claimant = await redis.getdel('operations:challenge:' + digest(code));
      if (!claimant) throw new ReportError(422, 'CHALLENGE_EXPIRED');
      const token = randomBytes(32).toString('base64url');
      await redis.set('operations:guest:' + digest(token), claimant, 'EX', 3600);
      return { token, publication: (JSON.parse(claimant) as Claimant).publication };
    },
    async guest(req: Request): Promise<Claimant | null> {
      const token = /(?:^|;\s*)scamtracker_dispute=([a-zA-Z0-9_-]{43})(?:;|$)/.exec(req.get('cookie') ?? '')?.[1];
      if (!token) return null;
      const data = await redis.get('operations:guest:' + digest(token));
      return data ? JSON.parse(data) as Claimant : null;
    },
  };
}
