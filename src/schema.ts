import { pgTable, uuid } from 'drizzle-orm/pg-core';
import { v7 } from 'uuid';

export const smokeRuns = pgTable('foundation_smoke_runs', {
  id: uuid().primaryKey().$defaultFn(v7),
});

export const smokeResults = pgTable('foundation_smoke_results', {
  id: uuid().primaryKey().$defaultFn(v7),
  runId: uuid('run_id').notNull().references(() => smokeRuns.id),
});
