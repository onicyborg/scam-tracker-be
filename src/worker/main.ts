import { z } from 'zod';
import { logger } from '../app';
import { createServices } from '../services';
import { scanFile } from './clamav';
import { createJobs, type Scanner } from './jobs';

const settings = z.object({
  CLAMAV_HOST: z.string().min(1).default('127.0.0.1'),
  CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  SCANNER: z.enum(['clamav', 'none']).default('clamav'),
  NODE_ENV: z.string().optional(),
}).parse(process.env);
if (settings.SCANNER === 'none' && settings.NODE_ENV === 'production') throw new Error('Invalid configuration: scanner is required in production');

const scan: Scanner = settings.SCANNER === 'none' ? async () => true : bytes => scanFile(settings.CLAMAV_HOST, settings.CLAMAV_PORT, bytes);
const wiring = createServices();
const jobs = createJobs(wiring.ctx, scan, wiring.account.APP_ORIGIN, logger);
let stopping = false;
let running: Promise<unknown> | undefined;

const tick = () => {
  if (running || stopping) return;
  running = jobs.drain(20).catch(error => logger.error({ message: String(error?.message ?? '').slice(0, 120) }, 'worker tick failed'))
    .finally(() => { running = undefined; });
};
const loop = setInterval(tick, 1500);
const maintenance = setInterval(() => { void jobs.cleanup().catch(() => logger.error({}, 'cleanup failed')); }, 10 * 60_000);
logger.info({ scanner: settings.SCANNER }, 'worker ready');
tick();

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    stopping = true;
    clearInterval(loop);
    clearInterval(maintenance);
    await running;
    await wiring.close();
  });
}
