import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './test/auth-spike/schema.mjs',
  out: './test/auth-spike/migrations',
  dbCredentials: { url: process.env.AUTH_SPIKE_DATABASE_URL ?? '' },
});
