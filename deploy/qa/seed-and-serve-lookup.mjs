import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { Redis } from 'ioredis';
import { createApps } from '../../dist/src/app.js';
import { banks, wallets } from '../../dist/src/checker/providers.js';
import { createChecker, identifierDigest } from '../../dist/src/checker/service.js';
import { qrisCrc } from '../../dist/contracts/qris-v1.js';

const databaseUrl = new URL(process.env.LOOKUP_QA_DATABASE_URL);
const redisUrl = new URL(process.env.LOOKUP_QA_REDIS_URL);
if (databaseUrl.hostname !== '127.0.0.1' || databaseUrl.pathname !== '/phase05_lookup' || redisUrl.hostname !== '127.0.0.1') {
  throw new Error('Use a migrated, disposable local phase05_lookup database and local Redis');
}

const pool = new Pool({ connectionString: databaseUrl.href });
const redis = new Redis(redisUrl.href);
const key = randomBytes(32);
const tlv = (tag, value) => tag + String(value.length).padStart(2, '0') + value;
const qris = nmid => {
  const prefix = '000201010211' + tlv('51', tlv('00', 'ID.CO.QRIS.WWW') + tlv('02', nmid))
    + '5204581253033605802ID5909MERCHANTX6005CITYX6304';
  return prefix + qrisCrc(prefix);
};

const rows = [];
const fixtures = [];
for (const [index, provider] of [...banks, ...wallets, { code: 'nmid' }].entries()) {
  const type = index < banks.length ? 'BANK' : index < banks.length + wallets.length ? 'WALLET' : 'QRIS';
  const path = type.toLowerCase();
  for (let sample = 0; sample < 700; sample++) {
    const suffix = String(index * 1000 + sample).padStart(8, '0');
    const value = type === 'BANK' ? '00' + suffix : type === 'WALLET' ? '089' + suffix : 'ID' + suffix.padStart(13, '0');
    const state = ['APPROVED', 'APPROVED', 'PENDING', 'RESTRICTED', 'WITHDRAWN'][sample % 5];
    rows.push({ type, namespace: provider.code, digest: identifierDigest(key, type, provider.code, value), state });
    const body = type === 'BANK' ? { bankCode: provider.code, accountNumber: value }
      : type === 'WALLET' ? { providerCode: provider.code, accountNumber: value } : { payload: qris(value) };
    fixtures.push({ path, body, expected: state === 'APPROVED' ? 'REPORTED' : 'NO_REPORTS_FOUND' });
  }
}

const existing = await pool.query('select count(*)::int as count from checker_identifiers');
if (existing.rows[0].count) throw new Error('Start with an empty lookup fixture database');
await pool.query(`
  with records as (
    select uuidv7() as id, type, namespace, digest, state
    from jsonb_to_recordset($1::jsonb) as input(type text, namespace text, digest text, state text)
  ), identifiers as (
    insert into checker_identifiers(id,type,namespace,digest)
    select id,type::checker_identifier_type,namespace,digest from records returning id
  )
  insert into checker_publications(id,identifier_id,state,summary,reviewed_at)
  select uuidv7(),identifiers.id,records.state::checker_publication_state,'Synthetic lookup fixture',now()
  from identifiers join records on records.id=identifiers.id
`, [JSON.stringify(rows)]);
await pool.query('analyze checker_identifiers');
await pool.query('analyze checker_publications');
const interleaved = [];
for (let sample = 0; sample < 700; sample++) {
  for (let provider = 0; provider <= banks.length + wallets.length; provider++) {
    interleaved.push(fixtures[provider * 700 + sample]);
  }
}
await writeFile(process.env.LOOKUP_QA_FIXTURES, JSON.stringify(interleaved), { mode: 0o600 });

const { publicApp, internalApp } = await createApps({
  checker: createChecker(pool, redis, key, 10000),
  async ready() { await pool.query('select 1'); await redis.ping(); },
  async enqueue() { throw new Error('Queue unused by lookup QA'); },
});
await publicApp.listen(18106, '127.0.0.1');
console.log(JSON.stringify({ identifiers: rows.length, fixtures: fixtures.length, port: 18106 }));
process.on('SIGTERM', async () => {
  await Promise.all([publicApp.close(), internalApp.close()]);
  redis.disconnect();
  await pool.end();
});
