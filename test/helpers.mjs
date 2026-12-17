import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { v7 } from 'uuid';
import { createApps, logger } from '../dist/src/app.js';
import { localStorage } from '../dist/src/core/storage.js';
import { resetAll } from '../dist/src/migrate.js';
import { apiRoutes } from '../dist/src/routes.js';
import { createServices } from '../dist/src/services.js';
import { createJobs } from '../dist/src/worker/jobs.js';

export const origin = 'https://scamtracker.example.com';
const databaseUrl = process.env.TEST_DATABASE_URL;
assert(databaseUrl, 'Set TEST_DATABASE_URL to a disposable PostgreSQL database');

/** Boots the real Nest/Express app against a freshly reset database, with synthetic mail, OTP and storage. */
export async function boot({ trustedProxyIps } = {}) {
  process.env.MIGRATION_DATABASE_URL = databaseUrl;
  await resetAll();
  const dir = mkdtempSync(join(tmpdir(), 'st-test-'));
  const mail = [];
  const env = {
    APP_ORIGIN: origin, AUTH_SECRET: randomBytes(32).toString('hex'),
    AUTH_EMAIL_ENCRYPTION_KEY: randomBytes(32).toString('hex'), AUTH_EMAIL_LOOKUP_KEY: randomBytes(32).toString('hex'),
    OTP_HMAC_SECRET: randomBytes(32).toString('hex'), DATABASE_URL: databaseUrl, VAULT_DATABASE_URL: databaseUrl,
    REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379/9', EMAIL_PROVIDER: 'mock', AUTH_MOCK_MAIL_FILE: join(dir, 'mail.jsonl'),
    OTP_PROVIDER: 'mock', AUTH_MOCK_PHONE_FILE: join(dir, 'phone.jsonl'), STORAGE_DRIVER: 'local', LOCAL_STORAGE_DIR: join(dir, 'storage'),
  };
  const wiring = createServices(env, { storage: localStorage(join(dir, 'storage')), sendEmail: async message => { mail.push(message); },
    // Site previews never leave the test machine.
    fetchPreview: async url => ({ url, finalUrl: url, reachable: true, status: 200, secure: true, certificateValid: true,
      title: 'Toko Palsu Sintetis', description: 'Diskon besar hari ini', siteName: null, checkedAt: new Date().toISOString() }) });
  if (wiring.redis.status !== 'ready') await once(wiring.redis, 'ready');
  await wiring.redis.flushdb();
  const quiet = { info() {}, error() {} };
  const { publicApp } = await createApps({
    ready: async () => {}, authHandler: wiring.auth.handler, trustedProxyIps,
    api: apiRoutes(origin, wiring.services, quiet), account: wiring.accountHandler,
  });
  await publicApp.init();
  const api = request(publicApp.getHttpServer());
  let scanResult = true;
  const jobs = createJobs(wiring.ctx, async () => scanResult, origin, quiet);
  const otps = () => existsSync(env.AUTH_MOCK_PHONE_FILE)
    ? readFileSync(env.AUTH_MOCK_PHONE_FILE, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];

  async function signUp(alias) {
    const email = `${alias}@example.test`;
    const password = 'synthetic-password-' + alias;
    await api.post('/api/auth/sign-up/email').set('Origin', origin).send({ email, password, name: alias }).expect(200);
    const link = new URL(mail.findLast(m => m.to === email && m.kind === 'verify').url);
    await api.get(link.pathname + link.search).expect(302);
    const login = await api.post('/api/auth/sign-in/email').set('Origin', origin).send({ email, password }).expect(200);
    const cookie = login.headers['set-cookie'].find(value => value.includes('session_token=')).split(';')[0];
    return { alias, email, password, cookie };
  }

  const as = user => ({
    get: path => api.get(path).set('Cookie', user?.cookie ?? ''),
    post: (path, body) => api.post(path).set('Origin', origin).set('Cookie', user?.cookie ?? '').send(body),
    put: (path, body) => api.put(path).set('Origin', origin).set('Cookie', user?.cookie ?? '').send(body),
    patch: (path, body) => api.patch(path).set('Origin', origin).set('Cookie', user?.cookie ?? '').send(body),
    del: path => api.delete(path).set('Origin', origin).set('Cookie', user?.cookie ?? ''),
  });

  async function verifyFully(user, phone) {
    const challenge = await as(user).post('/api/v1/me/phone/challenge', { phone }).set('Idempotency-Key', v7()).expect(200);
    const otp = otps().at(-1).code;
    await as(user).post('/api/v1/me/phone/verify', { challengeId: challenge.body.challengeId, otp }).expect(200);
    await as(user).put('/api/v1/me/profile', { fullName: 'Pengguna Sintetis ' + user.alias.slice(0, 4), birthDate: '1995-04-12', gender: 'FEMALE' }).expect(200);
  }

  async function upload(user, purpose = 'EVIDENCE', bytes = png) {
    const created = await api.post('/api/v1/uploads?purpose=' + purpose).set('Origin', origin).set('Cookie', user.cookie)
      .set('Content-Type', 'image/png').set('X-File-Name', 'bukti.png').send(bytes).expect(201);
    await jobs.drain();
    return created.body.id;
  }

  return {
    api, as, signUp, verifyFully, upload, jobs, wiring, mail,
    setScan(value) { scanResult = value; },
    async close() { await publicApp.close(); await wiring.close(); },
  };
}

// A real 40x30 PNG so sharp can re-encode it.
export const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACgAAAAeCAIAAADRv8uKAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAPUlEQVRIie3VsQ0AMAwCsD7E/yNPcFDPaAdL2SNFBJ+sT+ZYPKeOcNU7TYFEZRYSw2KxOCwGi8XisJivWLx2NTR5FSQngAAAAABJRU5ErkJggg==', 'base64');
export { logger };
