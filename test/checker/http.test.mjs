import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Redis } from 'ioredis';
import pg from 'pg';
import request from 'supertest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { createApps } from '../../dist/src/app.js';
import { checkerIdentifiers, checkerPublications } from '../../dist/src/schema.js';
import { createChecker, identifierDigest } from '../../dist/src/checker/service.js';
import { qrisCrc } from '../../dist/contracts/qris-v1.js';

const dbUrl = process.env.CHECKER_TEST_DATABASE_URL;
const redisUrl = process.env.CHECKER_TEST_REDIS_URL;
const errorCode = code => response => {
  assert.equal(response.body.status, code);
  assert.equal(response.body.code, code);
  assert.equal(response.body.requestId, response.headers['x-request-id']);
};

test('public checker contract on PostgreSQL, Redis and the application HTTP bootstrap', { skip: !dbUrl || !redisUrl }, async () => {
  const pool = new pg.Pool({ connectionString: dbUrl });
  const redis = new Redis(redisUrl);
  const key = randomBytes(32);
  const checker = createChecker(pool, redis, key, 80);
  const deps = { checker, async ready() {}, async enqueue() { return ''; } };
  const { publicApp, internalApp } = await createApps(deps);
  await publicApp.init();
  const api = request(publicApp.getHttpServer());
  const db = drizzle(pool);
  const insert = async (type, namespace, value, conflicted = false) => {
    const digest = identifierDigest(key, type, namespace, value);
    const [row] = await db.insert(checkerIdentifiers).values({ type, namespace, digest, conflicted }).returning({ id: checkerIdentifiers.id });
    return row.id;
  };
  const qr = (template, other = '') => {
    const tlv = (tag, value) => tag + String(value.length).padStart(2, '0') + value;
    const prefix = '000201010211' + other + tlv('51', tlv('00', 'ID.CO.QRIS.WWW') + template)
      + '5204581253033605802ID5909MERCHANTX6005CITYX6304';
    return prefix + qrisCrc(prefix);
  };

  try {
    const { body: catalog } = await api.get('/api/v1/reference/providers').expect(200);
    assert.deepEqual(catalog.banks.map(x => x.code), ['bca','bri','bni','mandiri','bsi','cimb-niaga','jenius','seabank','jago']);
    assert.deepEqual(catalog.wallets.map(x => x.code), ['gopay','ovo','dana','shopeepay','linkaja']);
    const rows = [];
    for (const [index, { code }] of catalog.banks.entries()) {
      const value = '001234567' + index;
      rows.push({ id: await insert('BANK', code, value), namespace: code });
      await api.post('/api/v1/checks/bank').send({ bankCode: code, accountNumber: '00-1234 567' + index }).expect(200, { status:'NO_REPORTS_FOUND' });
      await api.post('/api/v1/checks/bank').send({ bankCode: code, accountNumber: 'invalid' }).expect(422).expect(errorCode('INVALID_INPUT'));
    }
    const first = rows[0].id;
    const reviewedAt = new Date('2026-12-10T00:00:00Z');
    await db.insert(checkerPublications).values([
      { identifierId:first, state:'APPROVED', summary:'Ringkasan sintetis', reviewedAt, disputed:true },
      { identifierId:first, state:'PENDING', summary:'Ringkasan privat' },
      { identifierId:first, state:'DRAFT', summary:'Draft privat' },
    ]);
    await assert.rejects(insert('BANK', 'bca', '0012345670'));
    const match = await api.post('/api/v1/checks/bank').send({ bankCode:'bca', accountNumber:'00 12345670' }).expect(200)
      .expect('Cache-Control', 'no-store').expect('X-Robots-Tag', 'noindex, nofollow');
    assert.deepEqual(match.body, {
      status:'REPORTED', matchType:'EXACT_SCOPED_IDENTIFIER', display:{type:'BANK', maskedIdentifier:'••••5670'},
      approvedReportCount:1, corroboration:'NOT_ESTABLISHED', hasActiveDispute:true, reviewedAt:reviewedAt.toISOString(),
      summary:'Ringkasan sintetis', disclaimerCode:'ALLEGATION_NOT_VERDICT',
    });
    for (const { code } of catalog.banks.slice(1)) {
      await api.post('/api/v1/checks/bank').send({ bankCode:code, accountNumber:'0012345670' }).expect(200, { status:'NO_REPORTS_FOUND' });
    }
    // Same identifier after normalization, scoped by wallet provider.
    const walletNumber = '081234567890';
    const walletId = await insert('WALLET', 'dana', walletNumber);
    await db.insert(checkerPublications).values({ identifierId:walletId, state:'APPROVED', summary:'Contoh dompet', reviewedAt });
    for (const { code } of catalog.wallets) {
      const response = await api.post('/api/v1/checks/wallet').send({ providerCode:code, accountNumber:'+62 812-3456-7890' }).expect(200);
      assert.equal(response.body.status, code === 'dana' ? 'REPORTED' : 'NO_REPORTS_FOUND');
      await api.post('/api/v1/checks/wallet').send({ providerCode:code, accountNumber:'0812' }).expect(422).expect(errorCode('INVALID_INPUT'));
    }
    for (const { code } of catalog.banks) {
      const onlyThisBank = '0087654321';
      const identifierId = await insert('BANK', code, onlyThisBank);
      await db.insert(checkerPublications).values({ identifierId, state:'APPROVED', summary:'Bank fixture ' + code, reviewedAt });
      const result = await api.post('/api/v1/checks/bank').send({ bankCode:code, accountNumber:'00-8765 4321' }).expect(200);
      assert.equal(result.body.status, 'REPORTED', code);
      assert.equal(result.body.summary, 'Bank fixture ' + code);
      assert.equal(result.body.display.maskedIdentifier, '••••4321');
    }
    for (const { code } of catalog.wallets) {
      const onlyThisWallet = '089876543210';
      const identifierId = await insert('WALLET', code, onlyThisWallet);
      await db.insert(checkerPublications).values({ identifierId, state:'APPROVED', summary:'Wallet fixture ' + code, reviewedAt });
      const result = await api.post('/api/v1/checks/wallet').send({ providerCode:code, accountNumber:'+62 898-7654-3210' }).expect(200);
      assert.equal(result.body.status, 'REPORTED', code);
      assert.equal(result.body.summary, 'Wallet fixture ' + code);
      assert.equal(result.body.display.maskedIdentifier, '••••3210');
    }
    const nmid = 'ID0000000000001';
    const qrisId = await insert('QRIS', 'nmid', nmid);
    await db.insert(checkerPublications).values({ identifierId:qrisId, state:'APPROVED', summary:'Contoh QRIS', reviewedAt });
    const validQr = qr('0215' + nmid);
    const qrMatch = await api.post('/api/v1/checks/qris').send({ payload:validQr }).expect(200);
    assert.deepEqual(qrMatch.body.display, { type:'QRIS', maskedIdentifier:'ID••••0001' });
    await api.post('/api/v1/checks/qris').send({ payload:qr('') }).expect(200, { status:'INSUFFICIENT_IDENTIFIER' });
    const other = '0014ID.CO.QRIS.WWW0215ID0000000000002';
    await api.post('/api/v1/checks/qris').send({ payload:qr('0215' + nmid, '26' + other.length + other) }).expect(200, { status:'AMBIGUOUS_MATCH' });
    await api.post('/api/v1/checks/qris').send({ payload:'https://example.invalid' }).expect(422).expect(errorCode('UNSUPPORTED_QR'));
    await api.post('/api/v1/checks/qris').send({ payload:'X'.repeat(5000) }).expect(413).expect(errorCode('INVALID_INPUT'));
    await api.post('/api/v1/checks/bank').set('Content-Type','application/json').send('{').expect(400).expect(errorCode('INVALID_INPUT'));
    const another = await insert('BANK', 'bca', '0012345671', true);
    await db.insert(checkerPublications).values({ identifierId:another, state:'APPROVED', summary:'Conflict fixture', reviewedAt });
    await api.post('/api/v1/checks/bank').send({ bankCode:'bca', accountNumber:'0012345671' }).expect(200, { status:'AMBIGUOUS_MATCH' });
    redis.disconnect();
    await api.post('/api/v1/checks/bank').send({ bankCode:'bca', accountNumber:'0012345670' }).expect(503).expect(errorCode('SERVICE_UNAVAILABLE'));

    const limiterRedis = new Redis(redisUrl);
    try {
      const limited = createChecker(pool, limiterRedis, randomBytes(32), 1);
      const results = await Promise.all([limited.reserve('fixture'), limited.reserve('fixture')]);
      assert.equal(results.filter(value => value === 0).length, 1);
      assert(results.some(value => value > 0 && value <= 60));
      checker.reserve = limited.reserve;
      await api.post('/api/v1/checks/bank').send({ bankCode:'bca', accountNumber:'0012345670' }).expect(200);
      await api.post('/api/v1/checks/bank').send({ bankCode:'bca', accountNumber:'0012345670' })
        .expect(429).expect(errorCode('RATE_LIMITED')).expect('Retry-After', /^[0-9]+$/);
    } finally {
      limiterRedis.disconnect();
    }
  } finally {
    redis.disconnect();
    await Promise.all([publicApp.close(), internalApp.close(), pool.end()]);
  }
});

test('forwarded IPs are accepted only from configured reverse proxy peers', async () => {
  const deps = {
    async ready() {}, async enqueue() { return ''; },
    checker: {
      async reserve(peer) {
        observed.push(peer);
        return 0;
      },
      async lookup() { return { status:'NO_REPORTS_FOUND' }; },
    },
  };
  const observed = [];
  for (const trustedProxyIps of [undefined, ['127.0.0.1', '::1']]) {
    const { publicApp, internalApp } = await createApps({ ...deps, trustedProxyIps });
    try {
      await publicApp.listen(0, '127.0.0.1');
      await request(publicApp.getHttpServer()).post('/api/v1/checks/bank').set('X-Forwarded-For', '198.51.100.6')
        .send({ bankCode:'bca', accountNumber:'0012345678' }).expect(200);
    } finally {
      await Promise.all([publicApp.close(), internalApp.close()]);
    }
  }
  assert.deepEqual(observed, ['127.0.0.1', '198.51.100.6']);
});
