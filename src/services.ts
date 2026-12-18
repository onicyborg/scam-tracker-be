import { randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { readAccountConfig, readGowaConfig } from './account-config';
import { accountRoutes } from './account-routes';
import { createAccountAuth, type AuthMail } from './auth';
import { resendAuthMail } from './auth-mail';
import { renderEmail } from './email/templates';
import { readConfig } from './config';
import { createActors } from './core/actor';
import { authRateLimitStorage, createLimiter } from './core/rate-limit';
import { storageFromEnv, type Storage } from './core/storage';
import { createAccount } from './domain/account';
import type { Context } from './domain/context';
import { createDiscovery } from './domain/discovery';
import { createDiscussion } from './domain/discussion';
import { createModeration } from './domain/moderation';
import { createReportService } from './domain/reports';
import { createSitePreview, fetchPreview } from './domain/site-preview';
import { createSources } from './domain/sources';
import { createEmailChange } from './email-change';
import { createPhoneVerification } from './phone';
import { gowaDelivery } from './phone-delivery';
import { reservePhoneDelivery } from './phone-rate-limit';

/** Wires every dependency from the environment. Shared by the API, the worker and the tests. */
export function createServices(env = process.env, overrides: { storage?: Storage; sendEmail?(message: AuthMail): Promise<void>; fetchPreview?: typeof fetchPreview } = {}) {
  const config = readConfig(env);
  const account = readAccountConfig({ ACCOUNT_AUTH_ENABLED: 'true', ...env })!;
  const app = new Pool({ connectionString: config.DATABASE_URL, connectionTimeoutMillis: 3000, max: 10 });
  const vault = new Pool({ connectionString: account.VAULT_DATABASE_URL, connectionTimeoutMillis: 3000, max: 10 });
  const sendEmail = overrides.sendEmail ?? (account.EMAIL_PROVIDER === 'resend'
    ? resendAuthMail(account.RESEND_API_KEY, account.EMAIL_FROM, { replyTo: account.EMAIL_REPLY_TO })
    : async (message: AuthMail) => {
      // The mock keeps the rendered email so local QA can preview exactly what Resend would send.
      const { subject, html } = renderEmail(message);
      await appendFile(account.AUTH_MOCK_MAIL_FILE, JSON.stringify({ ...message, subject, html }) + '\n', { mode: 0o600 });
    });
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false, lazyConnect: false });
  redis.on('error', () => undefined);
  const auth = createAccountAuth(vault, {
    origin: account.APP_ORIGIN, secret: account.AUTH_SECRET,
    emailEncryptionKey: account.AUTH_EMAIL_ENCRYPTION_KEY, emailLookupKey: account.AUTH_EMAIL_LOOKUP_KEY, sendEmail,
    rateLimitStorage: authRateLimitStorage(redis),
  });
  const gowa = config.OTP_PROVIDER === 'gowa' ? readGowaConfig(env) : undefined;
  const mockPhoneFile = env.AUTH_MOCK_PHONE_FILE;
  if (!gowa && !mockPhoneFile?.startsWith('/')) throw new Error('Invalid configuration: AUTH_MOCK_PHONE_FILE');
  const phone = createPhoneVerification(vault, {
    identity: auth.identity, secret: account.OTP_HMAC_SECRET, reserve: reservePhoneDelivery(redis),
    send: gowa ? gowaDelivery({ url: gowa.GOWA_BASE_URL, username: gowa.GOWA_USERNAME, password: gowa.GOWA_PASSWORD, deviceId: gowa.GOWA_DEVICE_ID })
      : async (to, code) => {
        const messageId = randomUUID();
        await appendFile(mockPhoneFile!, JSON.stringify({ phone: to, code, messageId }) + '\n', { mode: 0o600 });
        return { status: 'active', messageId };
      },
  });
  const emailChange = createEmailChange(vault, { origin: account.APP_ORIGIN, identity: auth.identity, sendEmail });
  const db = drizzle(app);
  const actors = createActors(auth.auth, vault, app);
  const limit = createLimiter(redis);
  let emitter: Context['emit'] = () => undefined;
  const ctx: Context = { db, app, vault, actors, storage: overrides.storage ?? storageFromEnv(env), limit, emit: (code, scope) => emitter(code, scope) };
  const reports = createReportService(ctx);
  const sources = createSources(ctx);
  return {
    config, account, app, vault, redis, auth, ctx, emailChange,
    setEmitter(next: Context['emit']) { emitter = next; },
    services: {
      actors, limit, reports,
      sources,
      discovery: createDiscovery(ctx, reports, sources),
      discussion: createDiscussion(ctx, reports),
      moderation: createModeration(ctx, reports),
      sites: createSitePreview(ctx, overrides.fetchPreview),
      account: createAccount(ctx, auth, id => phone.status(id), redis),
    },
    accountHandler: accountRoutes(account.APP_ORIGIN, auth.auth, phone, emailChange,
      async id => (await vault.query<{ role: string }>('SELECT role FROM identity_vault.staff_roles WHERE user_id = $1', [id])).rows[0]?.role),
    async close() {
      redis.disconnect();
      await Promise.all([app.end(), vault.end()]);
    },
  };
}
export type Wiring = ReturnType<typeof createServices>;
