import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { v7 } from 'uuid';
import { boot } from './helpers.mjs';

let t;
let reporter, helper, member, guest;
let code;

before(async () => {
  t = await boot();
  reporter = await t.signUp('pelapor-satu');
  helper = await t.signUp('relawan-dua');
  member = await t.signUp('anggota-tiga');
  guest = t.as(null);
});
after(async () => { await t?.close(); });

test('verification levels gate reporting', async () => {
  const me = await t.as(reporter).get('/api/v1/me').expect(200);
  assert.equal(me.body.level, 'MEMBER');
  assert.deepEqual(me.body.checklist, { email: true, phone: false, profile: false });
  assert.equal(me.body.email, 'pe•••@example.test');
  const blocked = await t.as(reporter).post('/api/v1/reports', {}).set('Idempotency-Key', v7()).expect(403);
  assert.equal(blocked.body.code, 'FULL_VERIFICATION_REQUIRED');
  assert.deepEqual(blocked.body.missing, ['PHONE', 'PROFILE']);
  await t.as(reporter).put('/api/v1/me/profile', { fullName: 'X', birthDate: '2020-01-01', gender: 'MALE' }).expect(422);
  await t.verifyFully(reporter, '081234567801');
  await t.verifyFully(helper, '081234567802');
  const after = await t.as(reporter).get('/api/v1/me').expect(200);
  assert.equal(after.body.level, 'VERIFIED');
  assert.equal(after.body.profile.fullName.startsWith('Pengguna Sintetis'), true);
});

test('a report publishes immediately with its targets on the canvas', async () => {
  const evidence = await t.upload(reporter);
  const status = await t.as(reporter).get('/api/v1/uploads/' + evidence).expect(200);
  assert.equal(status.body.status, 'CLEAN');
  assert.match(status.body.sha256, /^[0-9a-f]{64}$/);
  const body = {
    title: 'Penjual ponsel fiktif di marketplace', category: 'JUAL_BELI',
    story: 'Saya transfer untuk membeli ponsel, setelah itu penjual memblokir semua kontak dan barang tidak pernah dikirim.',
    incidentDate: '2026-11-02', lossAmount: 3500000, districtCode: 'a17824701',
    targets: [{ kind: 'BANK', provider: 'bca', value: '0123 4567 89' }, { kind: 'PHONE', value: '0812-9999-0001' }],
    attachmentIds: [evidence], agreeTerms: true, agreePrivacy: true,
  };
  const missingConsent = await t.as(reporter).post('/api/v1/reports', { ...body, agreePrivacy: false }).set('Idempotency-Key', v7()).expect(422);
  assert.ok(missingConsent.body.fieldErrors.agreePrivacy);
  const key = v7();
  const created = await t.as(reporter).post('/api/v1/reports', body).set('Idempotency-Key', key).expect(201);
  code = created.body.code;
  assert.match(code, /^ST[2-9A-Z]{6}$/);
  const replay = await t.as(reporter).post('/api/v1/reports', body).set('Idempotency-Key', key).expect(201);
  assert.equal(replay.body.code, code);

  const detail = await guest.get('/api/v1/reports/' + code).expect(200);
  assert.equal(detail.body.status, 'PUBLISHED');
  const kinds = detail.body.intel.map(i => i.kind).sort();
  assert.deepEqual(kinds, ['BANK', 'LOCATION', 'PHONE', 'REPORT']);
  const bank = detail.body.intel.find(i => i.kind === 'BANK');
  assert.notEqual(bank.label, '0123456789', 'guests see a masked account number');
  assert.equal(detail.body.viewer.canChat, false);
  const signedIn = await t.as(member).get('/api/v1/reports/' + code).expect(200);
  assert.equal(signedIn.body.intel.find(i => i.kind === 'BANK').label, '0123456789');
  assert.equal(signedIn.body.viewer.canChat, true);
  assert.equal(signedIn.body.viewer.canPropose, false);
  await guest.get('/api/v1/files/' + evidence).expect(200);
});

test('the checker finds report targets and canvas information', async () => {
  const hit = await guest.post('/api/v1/checks', { type: 'BANK', provider: 'bca', value: '0123456789' }).expect(200);
  assert.equal(hit.body.status, 'REPORTED');
  assert.equal(hit.body.matches[0].report.code, code);
  const otherBank = await guest.post('/api/v1/checks', { type: 'BANK', provider: 'bri', value: '0123456789' }).expect(200);
  assert.equal(otherBank.body.status, 'NO_REPORTS_FOUND');
  const phone = await guest.post('/api/v1/checks', { type: 'PHONE', value: '+6281299990001' }).expect(200);
  assert.equal(phone.body.reportCount, 1);
  await guest.post('/api/v1/checks', { type: 'BANK', provider: 'bca', value: 'abc' }).expect(422);
});

test('verified users propose information that the reporter approves', async () => {
  const detail = await guest.get('/api/v1/reports/' + code).expect(200);
  const bank = detail.body.intel.find(i => i.kind === 'BANK');
  const forbidden = await t.as(member).post(`/api/v1/reports/${code}/intel`, { parentId: bank.id, kind: 'WALLET', provider: 'dana', value: '081277776666', relation: 'Dompet penampung' }).expect(403);
  assert.equal(forbidden.body.code, 'FULL_VERIFICATION_REQUIRED');
  const noParent = await t.as(helper).post(`/api/v1/reports/${code}/intel`, { kind: 'WALLET', provider: 'dana', value: '081277776666', relation: 'Dompet penampung' }).expect(422);
  assert.ok(noParent.body.fieldErrors.parentId);
  const proposal = await t.as(helper).post(`/api/v1/reports/${code}/intel`, { parentId: bank.id, kind: 'WALLET', provider: 'dana', value: '081277776666', relation: 'Dana dari rekening dipindah ke sini' }).expect(201);
  assert.equal(proposal.body.status, 'PROPOSED');
  await t.as(helper).post(`/api/v1/reports/${code}/intel`, { parentId: bank.id, kind: 'WALLET', provider: 'dana', value: '0812 7777 6666', relation: 'duplikat' }).expect(409);
  const mentioned = await guest.post('/api/v1/checks', { type: 'WALLET', provider: 'dana', value: '081277776666' }).expect(200);
  assert.equal(mentioned.body.status, 'MENTIONED');
  const inbox = await t.as(reporter).get('/api/v1/notifications').expect(200);
  assert.equal(inbox.body.items[0].type, 'INTEL_PROPOSED');
  await t.as(helper).post(`/api/v1/intel/${proposal.body.id}/decision`, { decision: 'APPROVE' }).expect(403);
  await t.as(reporter).post(`/api/v1/intel/${proposal.body.id}/decision`, { decision: 'APPROVE' }).expect(200);
  const reported = await guest.post('/api/v1/checks', { type: 'WALLET', provider: 'dana', value: '081277776666' }).expect(200);
  assert.equal(reported.body.status, 'REPORTED');
  const own = await t.as(reporter).post(`/api/v1/reports/${code}/intel`, { parentId: proposal.body.id, kind: 'LOCATION', districtCode: 'a17824701', relation: 'Lokasi penarikan dana' }).expect(201);
  assert.equal(own.body.status, 'APPROVED', 'the reporter adds information without review');
});

test('members discuss; guests only read', async () => {
  await guest.post(`/api/v1/reports/${code}/messages`, { body: 'halo', clientKey: v7() }).expect(401);
  const clientKey = v7();
  const first = await t.as(member).post(`/api/v1/reports/${code}/messages`, { body: 'Saya juga ditipu nomor yang sama.', clientKey }).expect(201);
  const again = await t.as(member).post(`/api/v1/reports/${code}/messages`, { body: 'Saya juga ditipu nomor yang sama.', clientKey }).expect(201);
  assert.equal(first.body.id, again.body.id);
  const chatFile = await t.upload(member, 'CHAT');
  await t.as(reporter).post(`/api/v1/reports/${code}/messages`, { body: 'Terima kasih, ada bukti?', replyToId: first.body.id, clientKey: v7() }).expect(201);
  await t.as(member).post(`/api/v1/reports/${code}/messages`, { body: '', attachmentId: chatFile, clientKey: v7() }).expect(201);
  const list = await guest.get(`/api/v1/reports/${code}/messages`).expect(200);
  assert.equal(list.body.items.length, 3);
  assert.equal(list.body.items[1].replyTo.id, first.body.id);
  assert.equal(list.body.items[0].author.alias, 'anggota-tiga');
  const notes = await t.as(member).get('/api/v1/notifications').expect(200);
  assert.ok(notes.body.items.some(n => n.type === 'MESSAGE_REPLY'));
});

test('rejected uploads never become evidence', async () => {
  t.setScan(false);
  const bad = await t.upload(reporter);
  t.setScan(true);
  const status = await t.as(reporter).get('/api/v1/uploads/' + bad).expect(200);
  assert.equal(status.body.status, 'REJECTED');
  await t.api.post('/api/v1/uploads?purpose=CHAT').set('Origin', 'https://scamtracker.example.com').set('Cookie', member.cookie)
    .set('Content-Type', 'image/png').send(Buffer.from('not an image')).expect(201);
  await t.jobs.drain();
});

test('exports render a PDF for verified users', async () => {
  await t.as(member).post(`/api/v1/reports/${code}/exports`).expect(403);
  const job = await t.as(helper).post(`/api/v1/reports/${code}/exports`).expect(202);
  await t.jobs.drain();
  const status = await t.as(helper).get('/api/v1/exports/' + job.body.id).expect(200);
  assert.equal(status.body.status, 'READY');
  const file = await t.as(helper).get(`/api/v1/exports/${job.body.id}/file`).buffer(true).parse((res, cb) => {
    const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks)));
  }).expect(200);
  assert.equal(file.body.subarray(0, 5).toString(), '%PDF-');
  await t.as(reporter).get('/api/v1/exports/' + job.body.id).expect(404);
});

test('map points come from location information', async () => {
  const map = await guest.get('/api/v1/map?period=all').expect(200);
  assert.equal(map.body.total, 1);
  assert.equal(map.body.districts[0].code, 'a17824701');
  assert.equal(map.body.districts[0].count, 1);
  const reports = await guest.get('/api/v1/map/a17824701/reports?period=all').expect(200);
  assert.equal(reports.body.items[0].code, code);
});

test('flags reach moderators who can hide content', async () => {
  const messages = await guest.get(`/api/v1/reports/${code}/messages`).expect(200);
  const target = messages.body.items[0];
  await t.as(reporter).post('/api/v1/flags', { kind: 'ABUSE', targetType: 'MESSAGE', targetId: target.id, reason: 'Pesan ini berisi data pribadi orang lain.' }).expect(201);
  await t.as(member).get('/api/v1/admin/flags').expect(403);
  const { rows: [user] } = await t.wiring.vault.query("SELECT id FROM identity_vault.users WHERE name = 'relawan-dua'");
  await t.wiring.vault.query("INSERT INTO identity_vault.staff_roles (user_id, role) VALUES ($1, 'MODERATOR')", [user.id]);
  await t.as(helper).get('/api/v1/admin/flags').expect(403, /STAFF_ONLY/);
  await t.wiring.vault.query('UPDATE identity_vault.users SET two_factor_enabled = true WHERE id = $1', [user.id]);
  const queue = await t.as(helper).get('/api/v1/admin/flags').expect(200);
  assert.equal(queue.body.items.length, 1);
  await t.as(helper).post(`/api/v1/admin/flags/${queue.body.items[0].id}/resolve`, { action: 'HIDE_TARGET', note: 'Melanggar privasi' }).expect(200);
  const after = await guest.get(`/api/v1/reports/${code}/messages`).expect(200);
  assert.equal(after.body.items[0].hidden, true);
  assert.equal(after.body.items[0].body, '');
  const summary = await t.as(helper).get('/api/v1/admin/summary').expect(200);
  assert.equal(summary.body.openFlags, 0);
});

test('persona changes and public profile', async () => {
  await t.as(member).patch('/api/v1/me/persona', { alias: 'admin-baru' }).expect(422);
  await t.as(member).patch('/api/v1/me/persona', { alias: 'pelapor-satu' }).expect(409);
  await t.as(member).patch('/api/v1/me/persona', { alias: 'penyamar-x', avatarColor: 'violet' }).expect(200);
  const me = await t.as(member).get('/api/v1/me').expect(200);
  assert.equal(me.body.persona.alias, 'penyamar-x');
  const profile = await guest.get('/api/v1/profiles/' + me.body.persona.publicId).expect(200);
  assert.equal(profile.body.persona.avatarColor, 'violet');
  assert.equal(profile.body.stats.messages, 1, 'the hidden message is not counted');
  assert.equal(JSON.stringify(profile.body).includes('Sintetis'), false, 'private identity never appears publicly');
});

test('reporters can withdraw; mutations need the app origin', async () => {
  await t.api.post(`/api/v1/reports/${code}/withdraw`).set('Origin', 'https://evil.example').set('Cookie', reporter.cookie).send({ reason: 'Masalah sudah selesai baik-baik.' }).expect(403);
  await t.as(reporter).post(`/api/v1/reports/${code}/withdraw`, { reason: 'Masalah sudah selesai baik-baik.' }).expect(200);
  await guest.get('/api/v1/reports/' + code).expect(404);
  const check = await guest.post('/api/v1/checks', { type: 'BANK', provider: 'bca', value: '0123456789' }).expect(200);
  assert.equal(check.body.status, 'NO_REPORTS_FOUND');
});
