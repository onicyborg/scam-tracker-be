import type { Redis } from 'ioredis';

const reserve = `
for i, limit in ipairs(ARGV) do
  if tonumber(redis.call('GET', KEYS[i]) or '0') >= tonumber(limit) then return 0 end
end
for i, _ in ipairs(ARGV) do
  if redis.call('INCR', KEYS[i]) == 1 then redis.call('EXPIRE', KEYS[i], 60) end
end
return 1
`;

export function reservePhoneDelivery(redis: Redis) {
  return async (keys: string[]) => {
    const scoped = keys.map(key => 'auth:otp:' + key);
    return await redis.eval(reserve, scoped.length, ...scoped, 1, 1, 30) === 1;
  };
}
