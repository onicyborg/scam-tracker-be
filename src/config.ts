import { isIP } from 'node:net';
import { z } from 'zod';

const url = (protocols: string[]) => z.string().refine(value => URL.canParse(value) && protocols.includes(new URL(value).protocol));
const schema = z.object({
  API_BIND_HOST: z.string().min(1).default('0.0.0.0'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  INTERNAL_PORT: z.coerce.number().int().min(1).max(65535).default(3002),
  DATABASE_URL: url(['postgres:', 'postgresql:']),
  REDIS_URL: url(['redis:', 'rediss:']),
  EMAIL_PROVIDER: z.enum(['mock', 'resend']).default('mock'),
  OTP_PROVIDER: z.enum(['mock', 'gowa']).default('mock'),
  // Addresses or CIDR ranges of the reverse proxy in front of the API (Express "trust proxy").
  TRUSTED_PROXY_IPS: z.string().transform(value => value.split(',').map(ip => ip.trim()))
    .refine(ips => ips.every(ip => {
      const [address, bits, extra] = ip.split('/');
      const family = isIP(address);
      if (family === 0 || extra !== undefined) return false;
      return bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= (family === 4 ? 32 : 128));
    })).optional(),
});

export function readConfig(env = process.env) {
  const result = schema.safeParse(env);
  if (!result.success) {
    throw new Error('Invalid configuration: ' + result.error.issues.map(issue => issue.path.join('.')).join(', '));
  }
  return result.data;
}
