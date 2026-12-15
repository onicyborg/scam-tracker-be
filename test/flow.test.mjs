import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, test } from 'node:test';
import { v7 } from 'uuid';
import { boot } from './helpers.mjs';

let t;
let reporter, helper, member, guest;
let code;

/** RFC 6238 code for the base32 secret in a TOTP URI. */
function totp(uri, offset = 0) {
  const secret = new URL(uri).searchParams.get('secret').replace(/=+$/, '');
  let bits = '';
  for (const char of secret) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char.toUpperCase()).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offset));
  const hmac = createHmac('sha1', key).update(counter).digest();
  const at = hmac[19] & 0xf;
  return String((hmac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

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

test('chat accepts video with ranged playback; files are cacheable and have thumbnails', async () => {
  const box = (type, ...children) => { const body = Buffer.concat(children); const head = Buffer.alloc(8); head.writeUInt32BE(8 + body.length); head.write(type, 4, 'latin1'); return Buffer.concat([head, body]); };
  const video = Buffer.concat([box('ftyp', Buffer.from('isom\0\0\0\0')), box('moov', box('udta', Buffer.from('+01.0+02.0/'))), box('mdat', Buffer.alloc(4096, 7))]);
  const send = (purpose, mime, bytes) => t.api.post('/api/v1/uploads?purpose=' + purpose).set('Origin', 'https://scamtracker.example.com')
    .set('Cookie', reporter.cookie).set('Content-Type', mime).set('X-File-Name', 'rekaman.mp4').send(bytes);
  await send('EVIDENCE', 'video/mp4', video).expect(415);
  const created = await send('CHAT', 'video/mp4', video).expect(201);
  await t.jobs.drain();
  const status = await t.as(reporter).get('/api/v1/uploads/' + created.body.id).expect(200);
  assert.equal(status.body.status, 'CLEAN');
  const raw = (req) => req.buffer(true).parse((res, cb) => { const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); });
  const part = await raw(t.as(reporter).get('/api/v1/files/' + created.body.id).set('Range', 'bytes=0-99')).expect(206);
  assert.equal(part.headers['content-range'], 'bytes 0-99/' + video.length);
  assert.equal(part.body.length, 100);
  const full = await raw(t.as(reporter).get('/api/v1/files/' + created.body.id)).expect(200);
  assert.equal(full.body.includes(Buffer.from('+01.0+02.0/')), false);

  const image = await t.upload(reporter, 'CHAT');
  const first = await raw(t.as(reporter).get('/api/v1/files/' + image + '?thumb=1')).expect(200);
  assert.match(first.headers['cache-control'], /private, max-age=/);
  await t.as(reporter).get('/api/v1/files/' + image + '?thumb=1').set('If-None-Match', first.headers.etag).expect(304);
  await t.as(member).get('/api/v1/files/' + image).expect(404);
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

test('super admins manage staff roles with re-authentication', async () => {
  const { rows: [owner] } = await t.wiring.vault.query("SELECT id FROM identity_vault.users WHERE name = 'pelapor-satu'");
  await t.wiring.vault.query("INSERT INTO identity_vault.staff_roles (user_id, role) VALUES ($1, 'SUPER_ADMIN')", [owner.id]);
  const enable = await t.as(reporter).post('/api/auth/two-factor/enable', { password: reporter.password }).expect(200);
  reporter.totpUri = enable.body.totpURI;
  const verified = await t.as(reporter).post('/api/auth/two-factor/verify-totp', { code: totp(enable.body.totpURI) }).expect(200);
  const rotated = verified.headers['set-cookie']?.find(value => value.includes('session_token='));
  if (rotated) reporter.cookie = rotated.split(';')[0];

  await t.as(helper).get('/api/v1/admin/staff').expect(403, /STAFF_ONLY/);
  const list = await t.as(reporter).get('/api/v1/admin/staff').expect(200);
  assert.deepEqual(list.body.items.map(i => [i.alias, i.role]), [['pelapor-satu', 'SUPER_ADMIN'], ['relawan-dua', 'MODERATOR']]);

  const target = (await t.as(reporter).get('/api/v1/admin/users?q=anggota')).body.items[0];
  assert.equal(target.role, null);
  const grant = { role: 'MODERATOR', reason: 'Relawan moderasi baru', password: reporter.password, totp: totp(enable.body.totpURI) };
  await t.as(helper).put('/api/v1/admin/staff/' + target.publicId, grant).expect(403, /STAFF_ONLY/);
  await t.as(reporter).put('/api/v1/admin/staff/' + target.publicId, { ...grant, password: 'salah-sandi' }).expect(403, /REAUTH_REQUIRED/);
  await t.as(reporter).put('/api/v1/admin/staff/' + target.publicId, { ...grant, totp: '000000' }).expect(403, /REAUTH_REQUIRED/);
  const self = (await t.as(reporter).get('/api/v1/me')).body.persona.publicId;
  await t.as(reporter).put('/api/v1/admin/staff/' + self, { ...grant, role: 'NONE' }).expect(409, /OWN_ROLE_LOCKED/);

  const granted = await t.as(reporter).put('/api/v1/admin/staff/' + target.publicId, grant).expect(200);
  assert.deepEqual(granted.body, { role: 'MODERATOR', mfa: false });
  const me = await t.as(member).get('/api/v1/me').expect(200);
  assert.equal(me.body.staffRole, null, 'role waits for two-factor authentication');
  assert.equal(me.body.pendingStaffRole, 'MODERATOR');
  const inbox = await t.as(member).get('/api/v1/notifications').expect(200);
  assert.equal(inbox.body.items[0].type, 'STAFF_ROLE');
  const { rows: trail } = await t.wiring.vault.query('SELECT next_role FROM identity_vault.staff_role_audit WHERE user_id = (SELECT id FROM identity_vault.users WHERE public_id = $1)', [target.publicId]);
  assert.deepEqual(trail.map(r => r.next_role), ['MODERATOR']);

  await t.as(reporter).put('/api/v1/admin/staff/' + target.publicId, { ...grant, role: 'NONE', reason: 'Masa tugas selesai', totp: totp(enable.body.totpURI) }).expect(200);
  const after = await t.as(reporter).get('/api/v1/admin/staff').expect(200);
  assert.equal(after.body.items.some(i => i.publicId === target.publicId), false);
  const summary = await t.as(reporter).get('/api/v1/admin/summary').expect(200);
  assert.ok(summary.body.audit.some(row => row.action === 'STAFF_ROLE_CHANGED'));
});

test('staff browse every user with filters; super admins unlock real identity data', async () => {
  const all = await t.as(helper).get('/api/v1/admin/users').expect(200);
  assert.equal(all.body.total, 3);
  assert.deepEqual(all.body.items.map(i => i.alias), ['anggota-tiga', 'relawan-dua', 'pelapor-satu'], 'newest first');
  assert.equal(all.body.items[0].identity, undefined, 'moderators never see identity data');
  assert.equal(all.body.unlock, null);
  const verified = await t.as(helper).get('/api/v1/admin/users?level=VERIFIED').expect(200);
  assert.deepEqual(verified.body.items.map(i => i.alias).sort(), ['pelapor-satu', 'relawan-dua']);
  const staff = await t.as(helper).get('/api/v1/admin/users?role=STAFF').expect(200);
  assert.deepEqual(staff.body.items.map(i => [i.alias, i.role]).sort(), [['pelapor-satu', 'SUPER_ADMIN'], ['relawan-dua', 'MODERATOR']]);
  const page = await t.as(helper).get('/api/v1/admin/users?cursor=' + (await t.wiring.vault.query("SELECT id FROM identity_vault.users WHERE name = 'relawan-dua'")).rows[0].id).expect(200);
  assert.deepEqual(page.body.items.map(i => i.alias), ['pelapor-satu']);
  await t.as(helper).get('/api/v1/admin/users?role=BOSS').expect(422);

  await t.as(helper).post('/api/v1/admin/identity/unlock', {}).expect(403, /STAFF_ONLY/);
  const totpUri = reporter.totpUri;
  const unlockBody = { purpose: 'ABUSE_INVESTIGATION', detail: 'Investigasi akun penyalahgunaan sintetis', password: reporter.password, totp: '000000' };
  await t.as(reporter).post('/api/v1/admin/identity/unlock', unlockBody).expect(403, /REAUTH_REQUIRED/);
  const unlocked = await t.as(reporter).post('/api/v1/admin/identity/unlock', { ...unlockBody, totp: totp(totpUri) }).expect(200);
  assert.ok(new Date(unlocked.body.unlock.expiresAt) > new Date());
  const shown = await t.as(reporter).get('/api/v1/admin/users?q=pelapor').expect(200);
  assert.equal(shown.body.items[0].identity.email, 'pelapor-satu@example.test');
  assert.equal(shown.body.items[0].identity.phone.endsWith('801'), true);
  assert.equal(shown.body.items[0].identity.profile.gender, 'FEMALE');
  await t.as(reporter).get('/api/v1/admin/users?q=pelapor').expect(200);
  const { rows: logs } = await t.wiring.vault.query("SELECT purpose FROM identity_vault.identity_access_logs WHERE target_id = (SELECT id FROM identity_vault.users WHERE name = 'pelapor-satu')");
  assert.deepEqual(logs.map(r => r.purpose), ['ABUSE_INVESTIGATION'], 'one access log per target per unlock');
  await t.as(reporter).del('/api/v1/admin/identity/unlock').expect(200);
  const hidden = await t.as(reporter).get('/api/v1/admin/users').expect(200);
  assert.equal(hidden.body.items[0].identity, undefined);
  assert.equal(hidden.body.unlock, null);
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

test('canvas details: recipient names, QRIS image, approximate points, repeat targets, site previews', async () => {
  const { qrisCrc } = await import('../dist/contracts/qris-v1.js');
  const tlv = (tag, value) => tag + String(value.length).padStart(2, '0') + value;
  const content = '000201010211' + tlv('51', tlv('00', 'ID.CO.QRIS.WWW') + tlv('02', 'ID1020000000777')) + '5204581253033605802ID'
    + tlv('59', 'TOKO SINTETIS') + tlv('60', 'BANDUNG') + '6304';
  const earlier = await t.upload(helper);
  await t.as(helper).post('/api/v1/reports', {
    title: 'Rekening yang sama dipakai menipu', category: 'JUAL_BELI', lossAmount: 2000000, districtCode: 'a17824705',
    story: 'Pelaku memakai rekening ini untuk menjual barang fiktif di grup media sosial lalu menghilang setelah transfer.',
    targets: [{ kind: 'BANK', provider: 'bca', value: '0987654321' }], attachmentIds: [earlier], agreeTerms: true, agreePrivacy: true,
  }).set('Idempotency-Key', v7()).expect(201);
  const evidence = await t.upload(reporter);
  const qrisImage = await t.upload(reporter, 'INTEL');
  const body = {
    title: 'Toko daring palsu meminta transfer', category: 'JUAL_BELI',
    story: 'Penjual meminta transfer ke rekening dan QRIS yang sama dengan laporan lain, lalu menghilang setelah uang dikirim.',
    lossAmount: 1200000, districtCode: 'a17824705', point: { lat: -6.912345, lng: 107.612345 },
    targets: [
      { kind: 'BANK', provider: 'bca', value: '0987654321', ownerName: 'Budi Santoso' },
      { kind: 'QRIS', value: content + qrisCrc(content), attachmentId: qrisImage },
      { kind: 'WEBSITE', value: 'toko-palsu.example' },
    ],
    attachmentIds: [evidence], agreeTerms: true, agreePrivacy: true,
  };
  const outside = await t.as(reporter).post('/api/v1/reports', { ...body, point: { lat: 51.5, lng: -0.1 } }).set('Idempotency-Key', v7()).expect(422);
  assert.ok(outside.body.fieldErrors['point.lat']);
  const created = await t.as(reporter).post('/api/v1/reports', body).set('Idempotency-Key', v7()).expect(201);

  const asGuest = (await guest.get('/api/v1/reports/' + created.body.code).expect(200)).body.intel;
  const bank = asGuest.find(i => i.kind === 'BANK');
  assert.equal(bank.details.ownerName, 'B••• S••••', 'guests see a masked recipient name');
  assert.deepEqual(bank.seenIn, { reports: 1, loss: 2000000 }, 'the same account appears in the earlier report');
  const qris = asGuest.find(i => i.kind === 'QRIS');
  assert.equal(qris.attachment, null, 'guests do not get the QRIS image');
  assert.equal(qris.details.city, 'BANDUNG');
  assert.deepEqual(asGuest.find(i => i.kind === 'LOCATION').point, { lat: -6.912, lng: 107.612 });

  const asMember = (await t.as(member).get('/api/v1/reports/' + created.body.code).expect(200)).body.intel;
  assert.equal(asMember.find(i => i.kind === 'BANK').details.ownerName, 'Budi Santoso');
  const image = asMember.find(i => i.kind === 'QRIS');
  assert.equal(image.details.ownerName, 'TOKO SINTETIS');
  assert.equal(image.attachment.id, qrisImage);
  await t.as(member).get('/api/v1/files/' + qrisImage).expect(200);

  const site = asMember.find(i => i.kind === 'WEBSITE');
  const preview = await guest.get('/api/v1/intel/' + site.id + '/preview').expect(200);
  assert.equal(preview.body.title, 'Toko Palsu Sintetis');
  await guest.get('/api/v1/intel/' + bank.id + '/preview').expect(404);
});
