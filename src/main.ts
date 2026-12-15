import { createApps, logger } from './app';
import { apiRoutes } from './routes';
import { createServices } from './services';
import { attachSocket } from './socket';
import { reports } from './schema';
import { eq } from 'drizzle-orm';

async function main() {
  const wiring = createServices();
  const { config, account, services } = wiring;
  const mail = setInterval(() => { void wiring.emailChange.deliverNotice().catch(() => logger.error('Account notification unavailable')); }, 5000).unref();
  const { publicApp, internalApp } = await createApps({
    trustedProxyIps: config.TRUSTED_PROXY_IPS,
    authHandler: wiring.auth.handler,
    api: apiRoutes(account.APP_ORIGIN, services, logger),
    account: wiring.accountHandler,
    async ready() {
      await wiring.app.query('SELECT 1 FROM public.reports LIMIT 1');
      await wiring.vault.query('SELECT 1 FROM identity_vault.users LIMIT 1');
      if (await wiring.redis.ping() !== 'PONG') throw new Error('Redis unavailable');
    },
    async metrics() {
      const pending = await services.moderation.pendingScans();
      return `scamtracker_ready 1\nscamtracker_attachments_pending ${pending}\n`;
    },
  });
  const socket = attachSocket(publicApp.getHttpServer(), account.APP_ORIGIN, async code =>
    (await wiring.ctx.db.select({ id: reports.id }).from(reports).where(eq(reports.code, code)).limit(1)).length > 0);
  wiring.setEmitter((code, scope) => socket.emit(code, scope));
  await Promise.all([publicApp.listen(config.API_PORT, config.API_BIND_HOST), internalApp.listen(config.INTERNAL_PORT, config.API_BIND_HOST)]);
  logger.info({ port: config.API_PORT }, 'API ready');
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, async () => {
      clearInterval(mail);
      socket.close();
      await Promise.all([publicApp.close(), internalApp.close()]);
      await wiring.close();
    });
  }
}

void main().catch(error => {
  const startupError = error as NodeJS.ErrnoException & { port?: number };
  if (startupError?.code === 'EADDRINUSE') logger.error({ code: startupError.code, port: startupError.port }, 'API port is already in use');
  else logger.error(error instanceof Error && error.message.startsWith('Invalid configuration:') ? error.message : 'API startup failed');
  process.exit(1);
});
