import { Pool } from 'pg';
import { Queue } from 'bullmq';
import pino from 'pino';
import { createApps } from './app';
import { readConfig } from './config';
import { redisConnection } from './redis';
import contract from '../contracts/smoke-v1.json';

const logger = pino();

async function main() {
  const config = readConfig();
  const pool = new Pool({ connectionString: config.DATABASE_URL, connectionTimeoutMillis: 3000 });
  const queue = new Queue(contract.queue, {
    connection: { ...redisConnection(config.REDIS_URL), maxRetriesPerRequest: 1, enableOfflineQueue: false }
  });
  queue.on('error', () => logger.error('Redis connection error'));
  const { publicApp, internalApp } = await createApps({
    async ready() {
      await pool.query('select 1');
      await queue.getJobCounts('waiting');
    },
    async enqueue(requestId) {
      await queue.add(contract.name, { requestId }, { jobId: requestId, removeOnComplete: 100, removeOnFail: 100 });
      return requestId;
    },
  });
  await Promise.all([publicApp.listen(3001, '0.0.0.0'), internalApp.listen(3002, '0.0.0.0')]);
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, async () => {
      await Promise.all([publicApp.close(), internalApp.close()]);
      await Promise.all([queue.close(), pool.end()]);
    });
  }
}

void main().catch(error => {
  logger.error(error instanceof Error && error.message.startsWith('Invalid configuration:') ? error.message : 'API startup failed');
  process.exit(1);
});
