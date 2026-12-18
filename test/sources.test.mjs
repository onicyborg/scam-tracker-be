import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { boot } from './helpers.mjs';

let t, owner, moderator, member;

async function grant(user, role) {
  const { rows: [row] } = await t.wiring.vault.query('SELECT id FROM identity_vault.users WHERE name = $1', [user.alias]);
  await t.wiring.vault.query('INSERT INTO identity_vault.staff_roles (user_id, role) VALUES ($1, $2)', [row.id, role]);
  await t.wiring.vault.query('UPDATE identity_vault.users SET two_factor_enabled = true WHERE id = $1', [row.id]);
}

before(async () => {
  t = await boot();
  owner = await t.signUp('pengelola-utama');
  moderator = await t.signUp('penjaga-dua');
  member = await t.signUp('anggota-tiga');
  await grant(owner, 'SUPER_ADMIN');
  await grant(moderator, 'MODERATOR');
});
after(async () => { await t?.close(); });

// Synthetic case shaped like a Facebook warning post: a BNI account and the WhatsApp number of the impostor.
const sourceCase = evidenceIds => ({
  sourceUrl: 'https://www.facebook.com/groups/contoh-grup/posts/1234567890',
  postedOn: '2026-10', modus: 'Mengaku anggota TNI, minta transfer uang muka', note: 'Bukti transfer dan tangkapan layar kontak.',
  evidenceIds, targets: [{ type: 'BANK', provider: 'bni', value: '2133 2289 42' }, { type: 'PHONE', value: '+62 877-9237-8876' }],
});

test('only a Super Admin can upload source evidence and add a public-source case', async () => {
  await t.as(member).post('/api/v1/admin/public-sources', sourceCase([])).expect(403, /STAFF_ONLY/);
  await t.as(moderator).post('/api/v1/admin/public-sources', sourceCase([])).expect(403, /STAFF_ONLY/);
  await t.api.post('/api/v1/uploads?purpose=SOURCE').set('Origin', 'https://scamtracker.example.com').set('Cookie', moderator.cookie)
    .set('Content-Type', 'image/png').set('X-File-Name', 'bukti.png').send(Buffer.from('x')).expect(403, /STAFF_ONLY/);

  await t.as(owner).post('/api/v1/admin/public-sources', sourceCase([])).expect(422, /evidenceIds/);
  const evidence = await t.upload(owner, 'SOURCE');
  await t.as(owner).post('/api/v1/admin/public-sources', { ...sourceCase([evidence]), sourceUrl: 'https://example.com/post' }).expect(422, /sourceUrl/);
  await t.as(owner).post('/api/v1/admin/public-sources', { ...sourceCase([evidence]), targets: [{ type: 'BANK', provider: 'bni', value: '12' }] })
    .expect(422, /targets\.0\.value/);

  const created = await t.as(owner).post('/api/v1/admin/public-sources', sourceCase([evidence])).expect(201);
  assert.equal(created.body.status, 'ACTIVE');
  assert.equal(created.body.postedMonth, '2026-10');
  assert.equal(created.body.reviewAt, '2027-10-01');
  assert.deepEqual(created.body.targets.map(x => [x.type, x.identifier]), [['BANK', '2133228942'], ['PHONE', '+6287792378876']]);
  await t.as(owner).post('/api/v1/admin/public-sources', sourceCase([evidence])).expect(409, /EVIDENCE_ALREADY_USED/);

  // The evidence file stays Super Admin only: not the public, not moderators.
  await t.as(null).get('/api/v1/files/' + evidence).expect(404);
  await t.as(member).get('/api/v1/files/' + evidence).expect(404);
  await t.as(moderator).get('/api/v1/files/' + evidence).expect(404);
  await t.as(owner).get('/api/v1/files/' + evidence).expect(200);
  await t.as(moderator).get('/api/v1/admin/public-sources').expect(403);
  const list = await t.as(owner).get('/api/v1/admin/public-sources').expect(200);
  assert.equal(list.body.items.length, 1);
  const audit = await t.wiring.app.query("SELECT action FROM audit_events WHERE target_type = 'SOURCE_CASE'");
  assert.deepEqual(audit.rows.map(r => r.action), ['SOURCE_CASE_CREATED']);
});

test('the checker shows public-source cases apart from reports, without the source or evidence', async () => {
  const bank = await t.as(null).post('/api/v1/checks', { type: 'BANK', provider: 'bni', value: '2133228942' }).expect(200);
  assert.equal(bank.body.status, 'NO_REPORTS_FOUND');
  assert.equal(bank.body.reportCount, 0);
  assert.equal(bank.body.publicSources.length, 1);
  assert.deepEqual(Object.keys(bank.body.publicSources[0]).sort(), ['id', 'modus', 'postedMonth', 'source']);
  assert.equal(bank.body.publicSources[0].source, 'FACEBOOK_GROUP');
  assert.doesNotMatch(JSON.stringify(bank.body), /facebook\.com|Bukti transfer/);
  const phone = await t.as(null).post('/api/v1/checks', { type: 'PHONE', value: '087792378876' }).expect(200);
  assert.equal(phone.body.publicSources.length, 1);
  const otherBank = await t.as(null).post('/api/v1/checks', { type: 'BANK', provider: 'bca', value: '2133228942' }).expect(200);
  assert.deepEqual(otherBank.body.publicSources, []);
});

test('a correction request reaches every Super Admin, and accepting it hides the case', async () => {
  const check = await t.as(null).post('/api/v1/checks', { type: 'BANK', provider: 'bni', value: '2133228942' }).expect(200);
  const caseId = check.body.publicSources[0].id;
  const reason = 'Rekening ini milik saya dan sudah dilaporkan salah ketik di grup.';
  await t.as(null).post(`/api/v1/public-sources/${caseId}/corrections`, { reason }).expect(401);
  await t.as(member).post(`/api/v1/public-sources/${caseId}/corrections`, { reason: 'salah' }).expect(422);
  await t.as(member).post(`/api/v1/public-sources/${caseId}/corrections`, { reason }).expect(201);
  const notes = await t.as(owner).get('/api/v1/notifications').expect(200);
  assert.ok(notes.body.items.some(n => n.type === 'SOURCE_CORRECTION'));
  const summary = await t.as(owner).get('/api/v1/admin/summary').expect(200);
  assert.equal(summary.body.sourceCorrections, 1);

  await t.as(moderator).get('/api/v1/admin/public-sources/corrections').expect(403);
  const queue = await t.as(owner).get('/api/v1/admin/public-sources/corrections').expect(200);
  assert.equal(queue.body.items.length, 1);
  await t.as(owner).post(`/api/v1/admin/public-sources/corrections/${queue.body.items[0].id}/resolve`, { action: 'HIDE_CASE', resolution: 'Bukti kepemilikan diterima.' }).expect(200);
  await t.as(owner).post(`/api/v1/admin/public-sources/corrections/${queue.body.items[0].id}/resolve`, { action: 'KEEP', resolution: 'Ulang lagi.' }).expect(409);
  const after = await t.as(null).post('/api/v1/checks', { type: 'BANK', provider: 'bni', value: '2133228942' }).expect(200);
  assert.deepEqual(after.body.publicSources, []);
  const mine = await t.as(member).get('/api/v1/notifications').expect(200);
  assert.ok(mine.body.items.some(n => n.type === 'SOURCE_CORRECTION_DECIDED'));

  // A Super Admin can restore it after review, which starts a new 12-month review period.
  const restored = await t.as(owner).post(`/api/v1/admin/public-sources/${caseId}/visibility`, { hidden: false, reason: 'Ditinjau ulang, data benar.' }).expect(200);
  assert.equal(restored.body.status, 'ACTIVE');
  const again = await t.as(null).post('/api/v1/checks', { type: 'BANK', provider: 'bni', value: '2133228942' }).expect(200);
  assert.equal(again.body.publicSources.length, 1);
});
