import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import request from 'supertest';
import { createAccountAuth } from '../../dist/src/auth.js';
import { accountRoutes } from '../../dist/src/account-routes.js';
import { createApps } from '../../dist/src/app.js';
import { createPhoneVerification } from '../../dist/src/phone.js';
import { staffVaultRoutes } from '../../dist/src/staff-vault.js';
import { createEmailChange } from '../../dist/src/email-change.js';

function totp(uri) {
  const secret = new URL(uri).searchParams.get('secret');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret].map(character => alphabet.indexOf(character).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map(byte => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const digest = createHmac('sha1', key).update(counter).digest();
  const value = digest.readUInt32BE(digest.at(-1) & 15) & 0x7fffffff;
  return String(value % 1000000).padStart(6, '0');
}

const origin = 'https://scamtracker.example.com';
const password = 'synthetic-password-7517';
const databaseUrl = process.env.AUTH_SPIKE_DATABASE_URL;
assert(databaseUrl);

test('contacts update atomically on the application HTTP bootstrap', async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const inbox = new Map();
  const notifications = [];
  const phoneInbox = new Map();
  let delivered = 0;
  let elapsed = 0;
  let delivery = 'active';
  const sendEmail = async message => {
    if (message.kind === 'changed') notifications.push(message.to);
    else inbox.set(message.kind + ':' + message.to, message.url);
  };
  const { auth, handler, identity } = createAccountAuth(pool, {
    origin, sendEmail, secret: randomBytes(32).toString('hex'),
    emailEncryptionKey: randomBytes(32).toString('hex'),
    emailLookupKey: randomBytes(32).toString('hex'),
  });
  const now = () => new Date(Date.now() + elapsed);
  const phone = createPhoneVerification(pool, {
    now, identity, secret: randomBytes(32).toString('hex'),
    reserve: async () => true,
    send: async (number, otp) => {
      delivered += 1;
      if (delivery !== 'active') return { status: delivery };
      phoneInbox.set(number, otp);
      return { status: 'active', messageId: randomUUID() };
    },
  });
  const change = createEmailChange(pool, { origin, identity, sendEmail, now });
  const routes = accountRoutes(origin, auth, phone, change);
  const { publicApp, internalApp } = await createApps({
    ready: async () => {}, enqueue: async id => id,
  }, handler, routes, staffVaultRoutes(origin, pool, { auth, handler, identity }));

  try {
    await publicApp.init();
    const api = request(publicApp.getHttpServer());
    const post = (path, cookie) => {
      const call = api.post(path).set('Origin', origin);
      return cookie ? call.set('Cookie', cookie) : call;
    };
    const login = async email => {
      const reply = await post('/api/auth/sign-in/email').send({ email, password }).expect(200);
      return reply.headers['set-cookie'].find(value => value.includes('session_token=')).split(';')[0];
    };
    async function register() {
      const ref = randomBytes(8).toString('hex');
      const email = ref + '@example.com';
      const signup = await post('/api/auth/sign-up/email').send({ email, password, name: 'test-' + ref }).expect(200);
      const link = new URL(inbox.get('verify:' + email));
      await api.get(link.pathname + link.search).expect(302);
      return { email, id: signup.body.user.id, cookie: await login(email) };
    }
    const read = cookie => api.get('/api/v1/me').set('Cookie', cookie);
    const issue = (cookie, number, key = randomUUID()) => post('/api/v1/me/phone/challenge', cookie)
      .set('Idempotency-Key', key).send({ phone: number });
    const verify = (cookie, challengeId, otp) => post('/api/v1/me/phone/verify', cookie).send({ challengeId, otp });
    const randomPhone = () => '+62812' + String(randomBytes(4).readUInt32BE()).padStart(10, '0').slice(0, 8);
    const first = await register();
    const other = await register();
    const extraSession = await login(first.email);
    await api.get('/api/v1/me').expect(401);
    const profile = await read(first.cookie).expect(200);
    assert.equal(profile.body.access, 'L1');
    assert.equal(profile.body.email, undefined);

    const number = randomPhone();
    const idem = randomUUID();
    const { body: { challengeId } } = await issue(first.cookie, number, idem).expect(200);
    const replay = await issue(first.cookie, number, idem).expect(200);
    assert.equal(replay.body.challengeId, challengeId);
    assert.equal(delivered, 1);
    await issue(first.cookie, randomPhone(), idem).expect(409);
    await verify(other.cookie, challengeId, phoneInbox.get(number)).expect(422);
    const badCode = phoneInbox.get(number) === '000000' ? '111111' : '000000';
    const parallel = await Promise.all(Array.from({ length: 7 }, () => verify(first.cookie, challengeId, badCode)));
    assert(parallel.every(response => response.status === 422));
    const attempts = await pool.query('SELECT attempts FROM identity_vault.phone_challenges WHERE id=$1', [challengeId]);
    assert.equal(attempts.rows[0].attempts, 0);
    await verify(first.cookie, challengeId, phoneInbox.get(number)).expect(422);

    const older = await issue(first.cookie, number).expect(200);
    const latest = await issue(first.cookie, number).expect(200);
    await verify(first.cookie, older.body.challengeId, phoneInbox.get(number)).expect(422);
    await verify(first.cookie, latest.body.challengeId, phoneInbox.get(number)).expect(200);
    await verify(first.cookie, latest.body.challengeId, phoneInbox.get(number)).expect(422);
    assert.equal((await read(first.cookie).expect(200)).body.access, 'L2');
    await read(extraSession).expect(200);

    const newNumber = randomPhone();
    const pending = await issue(first.cookie, newNumber).expect(200);
    assert.equal((await read(first.cookie)).body.phone.masked, '+62••••' + number.slice(-4));
    elapsed += 301000;
    await verify(first.cookie, pending.body.challengeId, phoneInbox.get(newNumber)).expect(422);
    assert.equal((await read(first.cookie)).body.access, 'L2');
    await read(extraSession).expect(200);

    const replace = await issue(first.cookie, newNumber).expect(200);
    await verify(first.cookie, replace.body.challengeId, phoneInbox.get(newNumber)).expect(200);
    assert.equal((await read(first.cookie).expect(200)).body.phone.masked, '+62••••' + newNumber.slice(-4));
    await read(extraSession).expect(401);

    const contested = randomPhone();
    const a = await issue(first.cookie, contested).expect(200);
    const otpA = phoneInbox.get(contested);
    const b = await issue(other.cookie, contested).expect(200);
    const otpB = phoneInbox.get(contested);
    const claims = await Promise.all([
      verify(first.cookie, a.body.challengeId, otpA),
      verify(other.cookie, b.body.challengeId, otpB),
    ]);
    assert.deepEqual(claims.map(result => result.status).sort(), [200, 409]);
    if (claims[0].status === 200) {
      await read(extraSession).expect(401);
      await read(first.cookie).expect(200);
    }
    const lastPhone = (await read(first.cookie)).body.phone.masked;
    const replacement = randomPhone();
    delivery = 'uncertain';
    const uncertainKey = randomUUID();
    const previousCount = delivered;
    await issue(first.cookie, replacement, uncertainKey).expect(503);
    const failedReplay = await issue(first.cookie, replacement, uncertainKey).expect(503);
    assert.equal(failedReplay.body.code, 'OTP_DELIVERY_UNCERTAIN');
    assert.equal(delivered, previousCount + 1);
    delivery = 'failed';
    const failure = await issue(first.cookie, randomPhone()).expect(503);
    assert.equal(failure.body.code, 'OTP_DELIVERY_FAILED');
    assert.equal((await read(first.cookie)).body.phone.masked, lastPhone);

    const revokeTest = await login(first.email);
    const listed = await api.get('/api/v1/me/sessions').set('Cookie', first.cookie).expect(200);
    const otherSession = listed.body.find(row => !row.current);
    assert.deepEqual(Object.keys(otherSession).sort(), ['createdAt', 'current', 'id']);
    await post('/api/v1/me/sessions/revoke', other.cookie).send({ id: otherSession.id }).expect(404);
    await post('/api/v1/me/sessions/revoke', first.cookie).send({ id: otherSession.id }).expect(200);
    await read(revokeTest).expect(401);
    const secondSession = await login(first.email);
    const updatedEmail = 'new-' + randomBytes(8).toString('hex') + '@example.com';
    await post('/api/v1/me/email/change', first.cookie).send({ email: updatedEmail, password: 'wrong' }).expect(403);
    await post('/api/v1/me/email/change', first.cookie).send({ email: updatedEmail, password }).expect(200);
    const expiredToken = new URL(inbox.get('change:' + updatedEmail)).searchParams.get('change');
    elapsed += 1801000;
    await post('/api/v1/me/email/confirm').send({ token: expiredToken }).expect(422);
    await post('/api/v1/me/email/change', first.cookie).send({ email: updatedEmail, password }).expect(200);
    const link = new URL(inbox.get('change:' + updatedEmail));
    const token = link.searchParams.get('change');
    assert(token);
    await login(first.email);
    const differentDevice = await post('/api/v1/me/email/confirm').send({ token }).expect(200);
    assert.equal(differentDevice.headers['set-cookie'], undefined);
    await change.deliverNotice();
    assert.deepEqual(notifications, [first.email]);
    await post('/api/v1/me/email/confirm').send({ token }).expect(422);
    await read(first.cookie).expect(200);
    await read(secondSession).expect(401);
    await post('/api/auth/sign-in/email').send({ email: first.email, password }).expect(401);
    await login(updatedEmail);

    await pool.query('INSERT INTO identity_vault.staff_roles (user_id, role) VALUES ($1, $2), ($3, $4)',
      [first.id, 'SUPER_ADMIN', other.id, 'MODERATOR']);
    const vaultPath = '/api/v1/admin/identity/' + other.id + '/access';
    const access = (cookie, body) => post(vaultPath, cookie).send(body);
    const purpose = 'AUTHORIZED_INVESTIGATION';
    await access(first.cookie, { purpose, password, totp: '000000' }).expect(403);
    await access(other.cookie, { purpose, password, totp: '000000' }).expect(403);
    const enroll = await post('/api/auth/two-factor/enable', first.cookie).send({ password }).expect(200);
    const enrolment = await post('/api/auth/two-factor/verify-totp', first.cookie)
      .send({ code: totp(enroll.body.totpURI) }).expect(200);
    const enrolledCookie = enrolment.headers['set-cookie'].find(value => value.includes('session_token=')).split(';')[0];
    await access(enrolledCookie, { password, totp: totp(enroll.body.totpURI) }).expect(422);
    await access(enrolledCookie, { purpose, password: 'incorrect', totp: totp(enroll.body.totpURI) }).expect(403);
    const disclosed = await access(enrolledCookie, { purpose, password, totp: totp(enroll.body.totpURI) }).expect(200);
    assert.equal(disclosed.body.email, other.email);
    const audit = await pool.query('SELECT actor_id, target_id, purpose FROM identity_vault.identity_access_logs WHERE actor_id=$1', [first.id]);
    assert.deepEqual(audit.rows, [{ actor_id: first.id, target_id: other.id, purpose }]);

    async function mfaLogin() {
      const reply = await post('/api/auth/sign-in/email').send({ email: updatedEmail, password }).expect(200);
      assert.equal(reply.body.twoFactorRedirect, true);
      return reply.headers['set-cookie'].filter(value => !/Max-Age=0/i.test(value)).map(value => value.split(';')[0]).join('; ');
    }
    const pendingA = await mfaLogin();
    const pendingB = await mfaLogin();
    await access(pendingA, { purpose, password, totp: totp(enroll.body.totpURI) }).expect(401);
    const backup = enroll.body.backupCodes[0];
    const recovered = await post('/api/auth/two-factor/verify-backup-code', pendingA).send({ code: backup }).expect(200);
    const recoveryCookie = recovered.headers['set-cookie'].find(value => value.includes('session_token=')).split(';')[0];
    await access(recoveryCookie, { purpose, password, totp: totp(enroll.body.totpURI) }).expect(403);
    await issue(recoveryCookie, randomPhone()).expect(403);
    assert.equal((await read(recoveryCookie).expect(200)).body.recoveryRequired, true);
    const replayedBackup = await post('/api/auth/two-factor/verify-backup-code', pendingB).send({ code: backup });
    assert([400, 401].includes(replayedBackup.status));
    const reEnrollment = await post('/api/auth/two-factor/enable', recoveryCookie).send({ password }).expect(200);
    const restored = await post('/api/auth/two-factor/verify-totp', recoveryCookie)
      .send({ code: totp(reEnrollment.body.totpURI) }).expect(200);
    const restoredCookie = restored.headers['set-cookie'].find(value => value.includes('session_token=')).split(';')[0];
    await access(restoredCookie, { purpose, password, totp: totp(reEnrollment.body.totpURI) }).expect(200);
    assert.equal((await read(restoredCookie).expect(200)).body.recoveryRequired, false);
  } finally {
    await Promise.all([publicApp.close(), internalApp.close()]);
    await pool.end();
  }
});
