import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/auth-schema.ts',
  schemaFilter: ['identity_vault'],
  migrations: { schema: 'drizzle_vault' },
  out: './drizzle-vault',
  dbCredentials: { url: process.env.VAULT_MIGRATION_DATABASE_URL ?? '' },
});
