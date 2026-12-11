import assert from 'node:assert/strict';
import { createSecretKey, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import request from 'supertest';
import { v7 } from 'uuid';
import { createPublicProfile } from '../../dist/src/public-profile.js';
import { createApps } from '../../dist/src/app.js';
import { createAccountAuth } from '../../dist/src/auth.js';
import { createIdentityCrypto } from '../../dist/src/identity-crypto.js';

const databaseUrl = process.env.AUTH_SPIKE_DATABASE_URL;
assert(databaseUrl, 'Set AUTH_SPIKE_DATABASE_URL to a disposable test database');
const origin = 'https://scamtracker.example.com';
const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

test('ADR-002 integrates Better Auth sessions with the Nest Express bootstrap', async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const email = `test-${v7()}@example.com`;
  let verificationUrl;
  let resetUrl;
  const encryptionKey = randomBytes(32);
  const lookupKey = randomBytes(32);
  const identity = createIdentityCrypto(createSecretKey(encryptionKey), createSecretKey(lookupKey));
  const { handler } = createAccountAuth(pool, {
    origin,
    secret: randomBytes(32).toString('hex'),
    emailEncryptionKey: encryptionKey.toString('hex'),
    emailLookupKey: lookupKey.toString('hex'),
    sendEmail: async ({ to, kind, url }) => {
      assert.equal(to, email);
      if (kind === 'verify') verificationUrl = url;
      else resetUrl = url;
    },
  });
  const { publicApp, internalApp } = await createApps({
    ready: async () => {},
    enqueue: async id => id,
  }, handler, undefined, undefined, createPublicProfile(pool));
  try {
    await publicApp.init();
    const api = request(publicApp.getHttpServer());
    const post = (path, from = origin) => api.post(path).set('Origin', from);
    const credentials = { email, password: 'disposable-synthetic-password' };
    await post('/api/auth/sign-up/email', 'https://wrong.example').send({
      ...credentials, name: 'tester-' + v7().slice(-12),
    }).expect(403);
    await post('/api/auth/sign-up/email').send({ ...credentials, name: 'Admin_01' }).expect(400);
    const signup = await post('/api/auth/sign-up/email').send({
      ...credentials, name: 'tester-' + v7().slice(-12),
    }).expect(200);
    assert.match(signup.body.user.id, uuidV7);
    assert.equal(signup.body.user.email, email);
    assert.equal(signup.body.user.emailCiphertext, undefined);
    const { rows: [identityRow] } = await pool.query(
      'SELECT email, email_ciphertext, public_id FROM identity_vault.users WHERE id = $1', [signup.body.user.id],
    );
    assert.equal(identityRow.email, identity.lookup('email', email));
    assert.equal(identity.open('auth-email:' + identityRow.email, identityRow.email_ciphertext), email);
    assert.throws(() => identity.open('other-user', identityRow.email_ciphertext));
    const stored = await pool.query('SELECT password FROM identity_vault.accounts WHERE user_id = $1', [signup.body.user.id]);
    assert.match(stored.rows[0].password, /^\$argon2id\$v=19\$/);
    await api.get('/api/v1/profiles/' + signup.body.user.id).expect(404);
    await api.get('/api/v1/profiles/' + identityRow.public_id).expect(404);
    await post('/api/auth/sign-in/email').send(credentials).expect(403);
    assert(verificationUrl, 'Expected a verification link in the email mock');
    const link = new URL(verificationUrl);
    await api.get(link.pathname + link.search).expect(302);
    const profile = await api.get('/api/v1/profiles/' + identityRow.public_id).expect(200);
    assert.deepEqual(profile.body, { id: identityRow.public_id, alias: signup.body.user.name });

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
      'INSERT INTO identity_vault.sessions (id, token, expires_at, user_id) VALUES ($1, $2, now(), $3)',
      [v7(), v7(), v7()],
    ), { code: '23503' });
    await api.post('/api/v1/foundation/echo').send({ message: 'synthetic' }).expect(200);
    const missing = await post('/api/auth/request-password-reset').send({ email: 'missing@example.com' }).expect(200);
    assert.equal(resetUrl, undefined);
    const existing = await post('/api/auth/request-password-reset').send({ email, redirectTo: origin + '/reset-password' }).expect(200);
    assert(resetUrl);
    assert.deepEqual(existing.body, missing.body);
    await post('/api/auth/revoke-session').set('Cookie', sessionCookie)
      .send({ token: current.body.session.token }).expect(200);
    const revoked = await api.get('/api/auth/get-session').set('Cookie', sessionCookie).expect(200);
    assert.equal(revoked.body, null);
    const callback = new URL(resetUrl);
    const redirect = await api.get(callback.pathname + callback.search).expect(302);
    const token = new URL(redirect.headers.location).searchParams.get('token');
    assert(token);
    const passwordUpdate = { token, newPassword: 'different-synthetic-password' };
    await post('/api/auth/reset-password').send(passwordUpdate).expect(200);
    await post('/api/auth/reset-password').send(passwordUpdate).expect(400);
    await post('/api/auth/sign-in/email').send(credentials).expect(401);
    await post('/api/auth/sign-in/email').send({ ...credentials, password: passwordUpdate.newPassword }).expect(200);
  } finally {
    await Promise.all([publicApp.close(), internalApp.close()]);
    await pool.end();
  }
});
