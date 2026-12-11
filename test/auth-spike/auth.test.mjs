import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { drizzleAdapter } from '@better-auth/drizzle-adapter';
import { betterAuth } from 'better-auth';
import { toNodeHandler } from 'better-auth/node';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import request from 'supertest';
import { v7 } from 'uuid';
import { createApps } from '../../dist/src/app.js';
import { passwordHashing } from '../../dist/src/password.js';
import { tables } from './schema.mjs';

const databaseUrl = process.env.AUTH_SPIKE_DATABASE_URL;
assert(databaseUrl, 'Set AUTH_SPIKE_DATABASE_URL to a disposable test database');
const origin = 'https://scamtracker.example.com';
const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

test('ADR-002 integrates Better Auth sessions with the Nest Express bootstrap', async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const email = `test-${v7()}@example.com`;
  let verificationUrl;
  let resetSent = false;
  const auth = betterAuth({
    secret: randomBytes(32).toString('hex'),
    baseURL: origin,
    logger: { disabled: true },
    database: drizzleAdapter(drizzle(pool), { provider: 'pg', schema: tables }),
    advanced: { database: { generateId: () => v7() } },
    emailAndPassword: {
      enabled: true,
      password: passwordHashing,
      requireEmailVerification: true,
      sendResetPassword: async () => { resetSent = true; },
    },
    emailVerification: {
      sendOnSignUp: true,
      sendVerificationEmail: async ({ url }) => { verificationUrl = url; },
    },
  });
  const { publicApp, internalApp } = await createApps({
    ready: async () => {},
    enqueue: async id => id,
  }, toNodeHandler(auth));
  try {
    await publicApp.init();
    const api = request(publicApp.getHttpServer());
    const post = (path, from = origin) => api.post(path).set('Origin', from);
    const credentials = { email, password: 'disposable-synthetic-password' };
    await post('/api/auth/sign-up/email', 'https://wrong.example').send({
      ...credentials, name: 'Synthetic Tester',
    }).expect(403);
    const signup = await post('/api/auth/sign-up/email').send({
      ...credentials, name: 'Synthetic Tester',
    }).expect(200);
    assert.match(signup.body.user.id, uuidV7);
    const stored = await pool.query('SELECT password FROM auth_spike.accounts WHERE user_id = $1', [signup.body.user.id]);
    assert.match(stored.rows[0].password, /^\$argon2id\$v=19\$/);
    await post('/api/auth/sign-in/email').send(credentials).expect(403);
    assert(verificationUrl, 'Expected a verification link in the email mock');
    const link = new URL(verificationUrl);
    await api.get(link.pathname + link.search).expect(302);

    await post('/api/auth/sign-in/email').send({ ...credentials, password: 'wrong-password' }).expect(401);
    const login = await post('/api/auth/sign-in/email').send(credentials).expect(200);
    const cookies = login.headers['set-cookie'];
    const cookie = cookies.find(value => value.includes('session_token='));
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /; Secure(?:;|$)/i);
    assert.match(cookie, /SameSite=Lax/i);
    assert.doesNotMatch(cookie, /Domain=/i);
    const sessionCookie = cookie.split(';')[0];
    const current = await api.get('/api/auth/get-session').set('Cookie', sessionCookie).expect(200);
    assert.match(current.body.session.id, uuidV7);
    assert.equal(current.body.session.userId, signup.body.user.id);
    await assert.rejects(pool.query(
      'INSERT INTO auth_spike.sessions (id, token, expires_at, user_id) VALUES ($1, $2, now(), $3)',
      [v7(), v7(), v7()],
    ), { code: '23503' });
    await api.post('/api/v1/foundation/echo').send({ message: 'synthetic' }).expect(200);
    const missing = await post('/api/auth/request-password-reset').send({ email: 'missing@example.com' }).expect(200);
    assert.equal(resetSent, false);
    const existing = await post('/api/auth/request-password-reset').send({ email }).expect(200);
    assert.equal(resetSent, true);
    assert.deepEqual(existing.body, missing.body);
    await post('/api/auth/revoke-session').set('Cookie', sessionCookie)
      .send({ token: current.body.session.token }).expect(200);
    const revoked = await api.get('/api/auth/get-session').set('Cookie', sessionCookie).expect(200);
    assert.equal(revoked.body, null);
  } finally {
    await Promise.all([publicApp.close(), internalApp.close()]);
    await pool.end();
  }
});
