import { Pool } from 'pg';
import { Queue } from 'bullmq';
import pino from 'pino';
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { createEmailChange } from './email-change';
import { createPublicProfile } from './public-profile';
import { staffVaultRoutes } from './staff-vault';
import { accountRoutes } from './account-routes';
import { createPhoneVerification } from './phone';
import { reservePhoneDelivery } from './phone-rate-limit';
import { gowaDelivery } from './phone-delivery';
import { appendFile } from 'node:fs/promises';
import { createAccountAuth, type AuthMail } from './auth';
import { resendAuthMail } from './auth-mail';
import { readAccountConfig, readGowaConfig } from './account-config';
import { createApps } from './app';
import { operationsMetrics } from './operations/metrics';
import { readConfig } from './config';
import { redisConnection } from './redis';
import contract from '../contracts/smoke-v1.json';
import { createChecker } from './checker/service';
import { createReports } from './reports/service';
import { reportRoutes } from './reports/routes';
import { makeReportStorage, storageSettings } from './reports/storage';
import { operationsRoutes } from './operations/routes';
import { operationsAccess } from './operations/access';
import { caseIdentity, caseRoutes } from './cases/routes';
import { createCases } from './cases/service';
import { attachCaseSocket } from './cases/socket';
import { phase07Routes, internalExportRoutes } from './phase07-routes';
import { createForum } from './community/service';
import { createIncidentMap } from './maps/service';
import { createExports } from './exports/service';
import { exportQueue } from '../contracts/phase07-v1';
import { startNoticeMail } from './operations/notice-mail';

const logger = pino();

async function main() {
  const config = readConfig();
  const pool = new Pool({ connectionString: config.DATABASE_URL, connectionTimeoutMillis: 3000 });
  const account = readAccountConfig();
  const vault = account && new Pool({ connectionString: account.VAULT_DATABASE_URL, connectionTimeoutMillis: 3000 });
  const sendEmail = account?.EMAIL_PROVIDER === 'resend'
    ? resendAuthMail(account.RESEND_API_KEY, account.EMAIL_FROM)
    : async (message: AuthMail) => {
      if (account?.EMAIL_PROVIDER !== 'mock') throw new Error('Email delivery unavailable');
      await appendFile(account.AUTH_MOCK_MAIL_FILE, JSON.stringify(message) + '\n', { mode: 0o600 });
    };
  const auth = account && vault && createAccountAuth(vault, {
    origin: account.APP_ORIGIN,
    secret: account.AUTH_SECRET,
    emailEncryptionKey: account.AUTH_EMAIL_ENCRYPTION_KEY,
    emailLookupKey: account.AUTH_EMAIL_LOOKUP_KEY,
    sendEmail,
  });
  const gowa = account && config.OTP_PROVIDER === 'gowa' ? readGowaConfig() : undefined;
  const mockFile = process.env.AUTH_MOCK_PHONE_FILE;
  if (account && !gowa && !mockFile?.startsWith('/')) {
    throw new Error('Invalid configuration: AUTH_MOCK_PHONE_FILE');
  }
  const redis = account || config.IDENTIFIER_HMAC_KEY ? new Redis(config.REDIS_URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false }) : undefined;
  const checker = config.IDENTIFIER_HMAC_KEY && redis
    ? createChecker(pool, redis, Buffer.from(config.IDENTIFIER_HMAC_KEY, 'hex'), config.CHECKER_REQUESTS_PER_MINUTE)
    : undefined;
  redis?.on('error', () => logger.error('Account rate limiter connection error'));
  const emailChange = account && vault && auth
    ? createEmailChange(vault, { origin: account.APP_ORIGIN, identity: auth.identity, sendEmail })
    : undefined;
  const processMail = emailChange && setInterval(() => {
    void emailChange.deliverNotice().catch(() => logger.error('Account notification unavailable'));
  }, 5000).unref();
  const accountHandler = account && vault && auth && redis && emailChange ? accountRoutes(account.APP_ORIGIN, auth.auth,
    createPhoneVerification(vault, {
      identity: auth.identity,
      secret: account.OTP_HMAC_SECRET,
      reserve: reservePhoneDelivery(redis),
      send: gowa ? gowaDelivery({
        url: gowa.GOWA_BASE_URL, username: gowa.GOWA_USERNAME, password: gowa.GOWA_PASSWORD, deviceId: gowa.GOWA_DEVICE_ID,
      }) : async (phone, code) => {
        const messageId = randomUUID();
        await appendFile(mockFile!, JSON.stringify({ phone, code, messageId }) + '\n', { mode: 0o600 });
        return { status: 'active', messageId };
      },
    }),
    emailChange, async id => (await vault.query<{role: string}>('select role from identity_vault.staff_roles where user_id=$1',[id])).rows[0]?.role,
  ) : undefined;
  const queue = new Queue(contract.queue, {
    connection: { ...redisConnection(config.REDIS_URL), maxRetriesPerRequest: 1, enableOfflineQueue: false }
  });
  queue.on('error', () => logger.error('Redis connection error'));
  const storage = process.env.REPORTS_ENABLED === 'true' ? storageSettings.safeParse(process.env) : undefined;
  if (storage && (!storage.success || !account || !auth || !vault || !config.IDENTIFIER_HMAC_KEY)) {
    throw new Error('Invalid configuration: reports require R2, account auth, and identifier key');
  }
  const reportStorage = storage?.success ? makeReportStorage(storage.data) : undefined;
  const access = process.env.OPERATIONS_ENABLED === 'true' && redis && account && config.IDENTIFIER_HMAC_KEY
    ? operationsAccess(redis, Buffer.from(config.IDENTIFIER_HMAC_KEY, 'hex'), account.APP_ORIGIN, sendEmail, process.env.TURNSTILE_SECRET_KEY) : undefined;
  const reportsHandler = reportStorage && account && auth && vault && config.IDENTIFIER_HMAC_KEY
    ? reportRoutes(account.APP_ORIGIN, auth.auth, vault,
      createReports(pool, reportStorage, Buffer.from(config.IDENTIFIER_HMAC_KEY, 'hex')), access)
    : undefined;
  const operationsHandler = reportStorage && account && vault && auth && access
    ? operationsRoutes(account.APP_ORIGIN, pool, vault, auth.auth, access, reportStorage)
    : undefined;
  if (operationsHandler && process.env.OPERATIONS_ENABLED === 'true' && process.env.NODE_ENV === 'production' && !process.env.TURNSTILE_SECRET_KEY) {
    throw new Error('Invalid configuration: operations require Turnstile in production');
  }
  const cases = account && vault && auth ? createCases(pool, reportStorage) : undefined;
  const caseAccounts = account && vault && auth ? caseIdentity(vault, auth.auth) : undefined;
  let caseSocket: ReturnType<typeof attachCaseSocket> | undefined;
  const casesHandler = cases && account && caseAccounts ? caseRoutes(account.APP_ORIGIN, caseAccounts, cases, {
    async publish(caseId) { await caseSocket?.publish(caseId); },
    async revoke(caseId, userId) { await caseSocket?.revoke(caseId, userId); },
  }, access?.reserve) : undefined;
  const exportToken = process.env.EXPORT_WORKER_TOKEN;
  if (exportToken && (!reportStorage || exportToken.length < 32)) throw new Error('Invalid configuration: exports require private storage and EXPORT_WORKER_TOKEN');
  const exportService = exportToken && reportStorage ? createExports(pool, reportStorage) : undefined;
  const exportJobs = exportService ? new Queue(exportQueue, {
    connection: { ...redisConnection(config.REDIS_URL), maxRetriesPerRequest: 1, enableOfflineQueue: false },
  }) : undefined;
  exportJobs?.on('error', () => logger.error('Export queue unavailable'));
  let activeDispatch: Promise<void> | undefined;
  const dispatchTimer = exportJobs && exportService ? setInterval(() => {
    if (activeDispatch) return;
    activeDispatch = exportService.dispatch(exportJobs).catch(() => logger.error('Export dispatch unavailable'))
      .finally(() => { activeDispatch = undefined; });
  }, 1500).unref() : undefined;
  const { publicApp, internalApp } = await createApps({
    phase07Handler: auth && account && vault
      ? phase07Routes(account.APP_ORIGIN, auth.auth, vault, createForum(pool, reportStorage), createIncidentMap(pool), exportService, access?.reserve)
      : undefined,
    internalExportHandler: exportToken && exportService ? internalExportRoutes(exportToken, exportService) : undefined,
    casesHandler,
    metrics: operationsHandler ? () => operationsMetrics(pool) : undefined,
    checker, trustedProxyIps: config.TRUSTED_PROXY_IPS, reportsHandler, operationsHandler: process.env.OPERATIONS_ENABLED === 'true' ? operationsHandler : undefined,
    async ready() {
      await pool.query('select 1');
      if (vault) await vault.query('select 1 from identity_vault.users limit 1');
      await queue.getJobCounts('waiting');
    },
    async enqueue(requestId) {
      await queue.add(contract.name, { requestId }, { jobId: requestId, removeOnComplete: 100, removeOnFail: 100 });
      return requestId;
    },
  }, auth?.handler, accountHandler,
    account && vault && auth ? staffVaultRoutes(account.APP_ORIGIN, vault, auth) : undefined,
    vault ? createPublicProfile(vault) : undefined);
  if (cases && account && caseAccounts) {
    caseSocket = attachCaseSocket(publicApp.getHttpServer(), account.APP_ORIGIN, cases, caseAccounts.identify);
  }
  await Promise.all([publicApp.listen(config.API_PORT, config.API_BIND_HOST), internalApp.listen(config.INTERNAL_PORT, config.API_BIND_HOST)]);
  const closeNotices = operationsHandler && process.env.OPERATIONS_ENABLED === 'true' && vault && account && auth
    ? startNoticeMail(pool, vault, auth.identity, account.APP_ORIGIN, sendEmail, logger) : undefined;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, async () => {
      if (dispatchTimer) clearInterval(dispatchTimer);
      await activeDispatch;
      await exportJobs?.close();
      await closeNotices?.();
      caseSocket?.close();
      await Promise.all([publicApp.close(), internalApp.close()]);
      if (processMail) clearInterval(processMail);
      redis?.disconnect();
      await Promise.all([queue.close(), pool.end(), vault?.end()]);
    });
  }
}

void main().catch(error => {
  const startupError = error as NodeJS.ErrnoException & { port?: number };
  if (startupError?.code === 'EADDRINUSE') {
    logger.error({ code: startupError.code, port: startupError.port }, 'API port is already in use');
  } else {
    logger.error(error instanceof Error && error.message.startsWith('Invalid configuration:') ? error.message : 'API startup failed');
  }
  process.exit(1);
});
