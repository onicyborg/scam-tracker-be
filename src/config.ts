import { z } from 'zod';

const url = (protocols: string[]) => z.string().refine(value => URL.canParse(value) && protocols.includes(new URL(value).protocol));
const schema = z.object({
  DATABASE_URL: url(['postgres:', 'postgresql:']),
  REDIS_URL: url(['redis:', 'rediss:']),
  EMAIL_PROVIDER: z.enum(['mock', 'resend']).default('mock'),
  OTP_PROVIDER: z.enum(['mock', 'gowa']).default('mock'),
});

export function readConfig(env = process.env) {
  const result = schema.safeParse(env);
  if (!result.success) {
    throw new Error('Invalid configuration: ' + result.error.issues.map(issue => issue.path.join('.')).join(', '));
  }
  return result.data;
}
