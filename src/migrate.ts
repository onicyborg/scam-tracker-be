import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';

async function main() {
  const target = process.argv[2];
  if (target !== 'app' && target !== 'vault') throw new Error('Migration target must be app or vault');
  const connectionString = target === 'app'
    ? process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL
    : process.env.VAULT_MIGRATION_DATABASE_URL;
  if (!connectionString) throw new Error('Migration connection is required');
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
  try {
    await migrate(drizzle(pool), target === 'app'
      ? { migrationsFolder: './drizzle' }
      : { migrationsFolder: './drizzle-vault', migrationsSchema: 'drizzle_vault' });
    console.log(target + ' migrations applied');
  } finally {
    await pool.end();
  }
}

void main().catch(error => {
  console.error('Migration failed', error instanceof Error ? error.name : 'UnknownError');
  process.exitCode = 1;
});
