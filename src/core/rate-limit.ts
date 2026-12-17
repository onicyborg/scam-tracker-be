import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { AppError } from './errors';

const script = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
if count <= tonumber(ARGV[1]) then return 0 end
return math.max(1, redis.call('TTL', KEYS[1]))
`;

export type Limiter = (scope: string, subject: string, max: number, windowSeconds: number) => Promise<void>;

/** Fixed-window limiter. Fails closed: an unavailable Redis blocks the protected action. */
export function createLimiter(redis: Redis | undefined): Limiter {
  return async (scope, subject, max, windowSeconds) => {
    if (!redis) throw new AppError(503, 'RATE_LIMIT_UNAVAILABLE');
    const key = 'st3:' + scope + ':' + createHash('sha256').update(subject).digest('hex').slice(0, 32);
    let retryAfter: unknown;
    try { retryAfter = await redis.eval(script, 1, key, max, windowSeconds); }
    catch { throw new AppError(503, 'RATE_LIMIT_UNAVAILABLE'); }
    if (typeof retryAfter === 'number' && retryAfter > 0) throw new AppError(429, 'RATE_LIMITED', { retryAfter });
  };
}

/** Better Auth rate-limit storage in Redis: shared by every API process and kept across restarts. Fails closed like the limiter above. */
export function authRateLimitStorage(redis: Redis) {
  return {
    async consume(key: string, rule: { window: number; max: number }) {
      const hashed = 'st3:auth:' + createHash('sha256').update(key).digest('hex').slice(0, 32);
      const retryAfter = await redis.eval(script, 1, hashed, rule.max, rule.window);
      return typeof retryAfter === 'number' && retryAfter > 0 ? { allowed: false, retryAfter } : { allowed: true, retryAfter: null };
    },
  };
}
