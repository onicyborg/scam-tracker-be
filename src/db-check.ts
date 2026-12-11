import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { smokeResults, smokeRuns } from './schema';

async function verify() {
  assert(process.env.DATABASE_URL, 'DATABASE_URL is required');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const db = drizzle(pool);
  try {
    await db.transaction(async tx => {
      const [run] = await tx.insert(smokeRuns).values({}).returning();
      const [result] = await tx.insert(smokeResults).values({ runId: run.id }).returning();
      assert.equal(run.id[14], '7');
      assert.equal(result.id[14], '7');
      assert.equal(result.runId, run.id);
      await assert.rejects(
        tx.transaction(nested => nested.insert(smokeResults).values({ runId: '01900000-0000-7000-8000-000000000000' })),
        (error: unknown) => (error as { cause?: { code?: string }; code?: string }).cause?.code === '23503' || (error as { code?: string }).code === '23503',
      );
      await tx.delete(smokeResults).where(eq(smokeResults.id, result.id));
      await tx.delete(smokeRuns).where(eq(smokeRuns.id, run.id));
    });
  } finally {
    await pool.end();
  }
}

void verify().then(() => console.log('UUIDv7 and foreign key verified'));
