import { isAbsolute } from 'node:path';
import { z } from 'zod';

const key = z.string().regex(/^[0-9a-f]{64}$/i);
const common = z.object({
  APP_ORIGIN: z.string().refine(value => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.origin === value && (url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)));
  }),
  AUTH_SECRET: z.string().min(32),
  AUTH_EMAIL_ENCRYPTION_KEY: key,
  AUTH_EMAIL_LOOKUP_KEY: key,
  OTP_HMAC_SECRET: key,
  VAULT_DATABASE_URL: z.string().regex(/^postgres(?:ql)?:\/\//),
});
const schema = z.discriminatedUnion('EMAIL_PROVIDER', [
  common.extend({ EMAIL_PROVIDER: z.literal('mock'), AUTH_MOCK_MAIL_FILE: z.string().refine(isAbsolute) }),
  common.extend({
    EMAIL_PROVIDER: z.literal('resend'), RESEND_API_KEY: z.string().min(1),
    // Either "noreply@domain" or "ScamTracker <noreply@domain>".
    EMAIL_FROM: z.union([z.email(), z.string().regex(/^[^<>"\r\n]{1,64} <[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+>$/)]),
    EMAIL_REPLY_TO: z.email().optional(),
  }),
]);

export function readAccountConfig(env = process.env) {
  if (env.ACCOUNT_AUTH_ENABLED !== 'true') return undefined;
  const result = schema.safeParse({ EMAIL_PROVIDER: 'mock', ...env });
  if (!result.success) {
    throw new Error('Invalid configuration: ' + result.error.issues.map(issue => issue.path.join('.')).join(', '));
  }
  const { AUTH_EMAIL_ENCRYPTION_KEY, AUTH_EMAIL_LOOKUP_KEY } = result.data;
  if (AUTH_EMAIL_ENCRYPTION_KEY.toLowerCase() === AUTH_EMAIL_LOOKUP_KEY.toLowerCase()) {
    throw new Error('Invalid configuration: use distinct identity encryption and lookup keys');
  }
  return result.data;
}

const gowaConfig = z.object({
  GOWA_BASE_URL: z.url().refine(value => value.startsWith('https://')),
  GOWA_USERNAME: z.string().min(1),
  GOWA_PASSWORD: z.string().min(1),
  GOWA_DEVICE_ID: z.string().min(1),
});

export function readGowaConfig(env = process.env) {
  const result = gowaConfig.safeParse(env);
  if (!result.success) {
    throw new Error('Invalid configuration: ' + result.error.issues.map(issue => issue.path.join('.')).join(', '));
  }
  return result.data;
}
