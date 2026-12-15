import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import type { Actors } from '../core/actor';
import type { Limiter } from '../core/rate-limit';
import type { Storage } from '../core/storage';
import { auditEvents, notifications } from '../schema';

export type Db = NodePgDatabase;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export type Context = {
  db: Db;
  app: Pool;
  vault: Pool;
  actors: Actors;
  storage: Storage;
  limit: Limiter;
  /** Tells live viewers of a report that something changed. */
  emit(code: string, scope: 'messages' | 'intel' | 'report'): void;
};

export async function audit(tx: Tx | Db, actorId: string, action: string, targetType: string, targetId: string,
  reason?: string | null, meta: Record<string, unknown> = {}) {
  await tx.insert(auditEvents).values({ actorId, action, targetType, targetId, reason: reason ?? null, meta });
}

export async function notify(tx: Tx | Db, userId: string, type: string, title: string, body: string, reportCode?: string | null) {
  await tx.insert(notifications).values({ userId, type, title, body, reportCode: reportCode ?? null });
}
