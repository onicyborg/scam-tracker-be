import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';

const urls = (env = process.env) => {
  const owner = env.MIGRATION_DATABASE_URL ?? env.DATABASE_URL_UNPOOLED ?? env.DATABASE_URL;
  return { owner, vaultOwner: env.VAULT_MIGRATION_DATABASE_URL ?? owner };
};

async function run(url: string | undefined, use: (pool: Pool) => Promise<void>) {
  if (!url) throw new Error('Migration connection is required');
  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 8000 });
  try { await use(pool); } finally { await pool.end(); }
}

export async function migrateAll() {
  const { owner, vaultOwner } = urls();
  await run(vaultOwner, pool => migrate(drizzle(pool), { migrationsFolder: './drizzle-vault', migrationsSchema: 'drizzle_vault' }));
  await run(owner, pool => migrate(drizzle(pool), { migrationsFolder: './drizzle' }));
}

/** Drops every ScamTracker schema and object, then applies the v3 migrations from scratch. */
export async function resetAll() {
  await run(urls().owner, async pool => {
    await pool.query(`
      DROP SCHEMA IF EXISTS identity_vault CASCADE;
      DROP SCHEMA IF EXISTS drizzle CASCADE;
      DROP SCHEMA IF EXISTS drizzle_vault CASCADE;
      DO $$ DECLARE r record; BEGIN
        FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
          EXECUTE format('DROP TABLE IF EXISTS public.%I CASCADE', r.tablename);
        END LOOP;
        FOR r IN SELECT p.oid::regprocedure AS fn FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public' AND p.prokind = 'f' AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e') LOOP
          EXECUTE format('DROP FUNCTION IF EXISTS %s CASCADE', r.fn);
        END LOOP;
        FOR r IN SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE n.nspname = 'public' AND t.typtype = 'e' LOOP
          EXECUTE format('DROP TYPE IF EXISTS public.%I CASCADE', r.typname);
        END LOOP;
      END $$;`);
  });
  await migrateAll();
}

if (require.main === module) {
  const action = process.argv[2] === 'reset' ? resetAll : migrateAll;
  void action().then(() => console.log(process.argv[2] === 'reset' ? 'Database reset and migrated' : 'Migrations applied')).catch(error => {
    console.error('Migration failed:', error instanceof Error ? error.message.replace(/postgres(ql)?:\/\/\S+/g, '<url>') : 'unknown error');
    process.exitCode = 1;
  });
}
