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
  await t.as(owner).post('/api/v1/admin/public-sources', { ...sourceCase([evidence]), sourceUrl: 'http://example.com/post' }).expect(422, /sourceUrl/);
  // A stated platform must match the link.
  await t.as(owner).post('/api/v1/admin/public-sources', { ...sourceCase([evidence]), source: 'X' }).expect(422, /sourceUrl/);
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
  assert.deepEqual([list.body.total, list.body.page, list.body.pageSize], [1, 1, 20]);
  const second = await t.as(owner).get('/api/v1/admin/public-sources?page=2&pageSize=10').expect(200);
  assert.deepEqual([second.body.items.length, second.body.total, second.body.page, second.body.pageSize], [0, 1, 2, 10]);
  assert.equal((await t.as(owner).get('/api/v1/admin/public-sources?kind=WALLET').expect(200)).body.total, 0);
  assert.equal((await t.as(owner).get('/api/v1/admin/public-sources?kind=BANK').expect(200)).body.total, 1);
  await t.as(owner).get('/api/v1/admin/public-sources?pageSize=13').expect(422);
  const audit = await t.wiring.app.query("SELECT action FROM audit_events WHERE target_type = 'SOURCE_CASE'");
  assert.deepEqual(audit.rows.map(r => r.action), ['SOURCE_CASE_CREATED']);
});

test('the checker shows public-source cases apart from reports, without the source or evidence', async () => {
  const bank = await t.as(null).post('/api/v1/checks', { type: 'BANK', provider: 'bni', value: '2133228942' }).expect(200);
  assert.equal(bank.body.status, 'NO_REPORTS_FOUND');
  assert.equal(bank.body.reportCount, 0);
  assert.equal(bank.body.publicSources.length, 1);
  assert.deepEqual(Object.keys(bank.body.publicSources[0]).sort(), ['code', 'id', 'modus', 'postedMonth', 'source', 'sourceLabel']);
  assert.match(bank.body.publicSources[0].code, /^ST[2-9A-HJKMNP-Z]{6}$/);
  assert.equal(bank.body.publicSources[0].source, 'FACEBOOK_GROUP');
  assert.equal(bank.body.publicSources[0].sourceLabel, 'grup Facebook');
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

test('each case has a room with discussion, canvas and export that never counts as a report', async () => {
  await t.verifyFully(member, '081234567803');
  const check = await t.as(null).post('/api/v1/checks', { type: 'BANK', provider: 'bni', value: '2133228942' }).expect(200);
  const { code } = check.body.publicSources[0];

  // The room page: no reporter, no post link for the public, the case as the root and each number below it.
  const room = await t.as(null).get('/api/v1/reports/' + code).expect(200);
  assert.equal(room.body.kind, 'PUBLIC_SOURCE');
  assert.equal(room.body.author.alias, 'sumber-publik');
  assert.equal(room.body.publicSource.postedMonth, '2026-10');
  assert.equal(room.body.publicSource.sourceUrl, null);
  assert.doesNotMatch(JSON.stringify(room.body), /facebook\.com|Bukti transfer/);
  assert.deepEqual(room.body.intel.map(i => [i.kind, i.status]), [['REPORT', 'APPROVED'], ['BANK', 'APPROVED'], ['PHONE', 'APPROVED']]);
  const forOwner = await t.as(owner).get('/api/v1/reports/' + code).expect(200);
  assert.match(forOwner.body.publicSource.sourceUrl, /facebook\.com/);

  // Never listed, counted or matched as a report.
  const list = await t.as(null).get('/api/v1/reports').expect(200);
  assert.ok(!list.body.items.some(r => r.code === code));
  const stats = await t.as(null).get('/api/v1/stats').expect(200);
  assert.equal(stats.body.reports, 0);
  assert.equal(stats.body.intel, 0);

  // Canvas: a verified member's addition is published at once, but only after vouching for it.
  const root = room.body.intel.find(i => i.kind === 'REPORT');
  const wallet = { parentId: root.id, kind: 'WALLET', provider: 'dana', value: '081277770001', relation: 'Nomor DANA yang juga dipakai pelaku' };
  await t.as(member).post(`/api/v1/reports/${code}/intel`, wallet).expect(422, /agreeAccountable/);
  const added = await t.as(member).post(`/api/v1/reports/${code}/intel`, { ...wallet, agreeAccountable: true }).expect(201);
  assert.equal(added.body.status, 'APPROVED');
  const walletCheck = await t.as(null).post('/api/v1/checks', { type: 'WALLET', provider: 'dana', value: '081277770001' }).expect(200);
  assert.equal(walletCheck.body.status, 'NO_REPORTS_FOUND');
  const audit = await t.wiring.app.query("SELECT meta FROM audit_events WHERE action = 'INTEL_ADDED' AND target_id = $1", [added.body.id]);
  assert.equal(audit.rows[0].meta.agreeAccountable, true);
  assert.match(audit.rows[0].meta.agreementVersion, /^\d{4}-\d{2}-\d{2}$/);
  // The room summary lists only the numbers from the post, never users' additions.
  const withAddition = await t.as(member).get('/api/v1/reports/' + code).expect(200);
  assert.deepEqual(withAddition.body.targets.map(x => x.kind), ['BANK', 'PHONE']);
  // Its author can still take back information that went live at once; other users cannot.
  await t.as(owner).del('/api/v1/intel/' + added.body.id).expect(404);
  await t.as(member).del('/api/v1/intel/' + added.body.id).expect(200);
  const retracted = await t.wiring.app.query("SELECT 1 FROM audit_events WHERE action = 'INTEL_RETRACTED' AND target_id = $1", [added.body.id]);
  assert.equal(retracted.rowCount, 1);

  // Discussion works as on a report; the room itself cannot be flagged as a report, its messages can.
  const message = await t.as(member).post(`/api/v1/reports/${code}/messages`, { body: 'Nomor ini juga menghubungi saya minggu lalu.', clientKey: '01890000-0000-7000-8000-000000000001' }).expect(201);
  const messages = await t.as(null).get(`/api/v1/reports/${code}/messages`).expect(200);
  assert.equal(messages.body.items.length, 1);
  await t.as(member).post('/api/v1/flags', { kind: 'DISPUTE', targetType: 'REPORT', targetId: room.body.id, reason: 'Ini bukan laporan yang benar.' }).expect(404);
  await t.as(owner).post('/api/v1/flags', { kind: 'ABUSE', targetType: 'MESSAGE', targetId: message.body.id, reason: 'Pesan perlu ditinjau moderator.' }).expect(201);
  const queue = await t.as(owner).get('/api/v1/admin/flags').expect(200);
  assert.equal(queue.body.items.find(f => f.targetId === message.body.id).target.roomKind, 'PUBLIC_SOURCE');

  // The PDF carries the post link and the case evidence for verified members.
  const job = await t.as(member).post(`/api/v1/reports/${code}/exports`).expect(202);
  await t.jobs.drain();
  const file = await t.as(member).get(`/api/v1/exports/${job.body.id}/file`).buffer(true).parse((res, cb) => {
    const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks)));
  }).expect(200);
  assert.equal(file.body.subarray(0, 5).toString(), '%PDF-');
  assert.ok(file.body.includes('facebook.com/groups/contoh-grup'));

  // Hiding the case hides its room; restoring brings both back.
  const caseId = check.body.publicSources[0].id;
  await t.as(owner).post(`/api/v1/admin/public-sources/${caseId}/visibility`, { hidden: true, reason: 'Ditinjau ulang sementara.' }).expect(200);
  await t.as(null).get('/api/v1/reports/' + code).expect(410);
  await t.as(member).post(`/api/v1/reports/${code}/messages`, { body: 'Masih bisa?', clientKey: '01890000-0000-7000-8000-000000000002' }).expect(404);
  await t.as(owner).post(`/api/v1/admin/public-sources/${caseId}/visibility`, { hidden: false, reason: 'Selesai ditinjau.' }).expect(200);
  await t.as(null).get('/api/v1/reports/' + code).expect(200);
});

test('the platform is read from the link: X, Threads and any other https page', async () => {
  const cases = [
    ['https://x.com/contoh_akun/status/1234567890123456789', 'X', 'X (Twitter)', '1234567001'],
    ['https://www.threads.com/@contoh/post/AbCdEf', 'THREADS', 'Threads', '1234567002'],
    ['https://mediakonsumen.com/2026/10/01/contoh-surat-pembaca', 'WEB', 'situs web', '1234567003'],
  ];
  for (const [sourceUrl, source, label, account] of cases) {
    const evidence = await t.upload(owner, 'SOURCE');
    const created = await t.as(owner).post('/api/v1/admin/public-sources', {
      ...sourceCase([evidence]), sourceUrl, targets: [{ type: 'BANK', provider: 'bca', value: account }],
    }).expect(201);
    assert.deepEqual([created.body.source, created.body.sourceLabel], [source, label]);
    const check = await t.as(null).post('/api/v1/checks', { type: 'BANK', provider: 'bca', value: account }).expect(200);
    assert.deepEqual(check.body.publicSources.map(x => x.source), [source]);
  }
  const ref = await t.as(null).get('/api/v1/reference').expect(200);
  assert.ok(ref.body.sourcePlatforms.some(p => p.code === 'X' && p.label === 'X (Twitter)'));
});

test('a QRIS is recorded by its NMID, typed from the picture or read from the code, and the QRIS checker finds it', async () => {
  const { qrisCrc } = await import('../dist/contracts/qris-v1.js');
  const tlv = (tag, value) => tag + String(value.length).padStart(2, '0') + value;
  const payload = nmid => {
    const content = '000201010211' + tlv('51', tlv('00', 'ID.CO.QRIS.WWW') + tlv('02', nmid)) + '5204581253033605802ID' + tlv('59', 'CONTOH TOKO') + tlv('60', 'KOTA UJI') + '6304';
    return content + qrisCrc(content);
  };
  const typed = await t.upload(owner, 'SOURCE');
  const created = await t.as(owner).post('/api/v1/admin/public-sources', {
    ...sourceCase([typed]), sourceUrl: 'https://x.com/contoh_akun/status/1234567890123456780',
    targets: [{ type: 'QRIS', value: 'id 1023 2894 48426' }, { type: 'PHONE', value: '081959354425' }],
  }).expect(201);
  assert.deepEqual(created.body.targets.map(x => [x.type, x.identifier]), [['QRIS', 'ID1023289448426'], ['PHONE', '+6281959354425']]);
  const scanned = await t.upload(owner, 'SOURCE');
  const second = await t.as(owner).post('/api/v1/admin/public-sources', {
    ...sourceCase([scanned]), targets: [{ type: 'QRIS', value: payload('ID1020000000888') }],
  }).expect(201);
  assert.deepEqual(second.body.targets.map(x => x.identifier), ['ID1020000000888']);
  await t.as(owner).post('/api/v1/admin/public-sources', { ...sourceCase([scanned]), targets: [{ type: 'QRIS', value: 'bukan qris' }] })
    .expect(422, /targets\.0\.value/);

  const check = await t.as(null).post('/api/v1/checks', { type: 'QRIS', payload: payload('ID1023289448426') }).expect(200);
  assert.deepEqual(check.body.publicSources.map(x => x.source), ['X']);
  assert.equal((await t.as(owner).get('/api/v1/admin/public-sources?kind=QRIS').expect(200)).body.total, 2);
});

test('source links and QRIS values that must be refused or classified safely', async () => {
  // Refused attempts reuse one spare file; each accepted case needs its own (evidence is used once).
  const spare = await t.upload(owner, 'SOURCE');
  const create = async (patch, status) => {
    const evidence = status === 201 ? await t.upload(owner, 'SOURCE') : spare;
    return t.as(owner).post('/api/v1/admin/public-sources', { ...sourceCase([evidence]), ...patch }).expect(status);
  };
  const bank = n => ({ targets: [{ type: 'BANK', provider: 'bca', value: '98765430' + n }] });
  // Only https links; look-alike hosts never pass as a known platform.
  for (const sourceUrl of ['javascript:alert(1)', 'http://x.com/a/status/1', 'ftp://x.com/a', 'x.com/a/status/1', 'https://']) {
    await create({ sourceUrl, ...bank('01') }, 422);
  }
  const cases = [
    ['https://x.com.evil.example/a/status/1', 'WEB', '02'], ['https://evilx.com/a/status/1', 'WEB', '03'],
    ['https://notfacebook.com/groups/1', 'WEB', '04'], ['https://MOBILE.Twitter.com/a/status/1', 'X', '05'],
    ['https://m.facebook.com/groups/1/posts/2', 'FACEBOOK_GROUP', '06'], ['https://www.instagram.com/p/AbC/', 'INSTAGRAM', '07'],
    ['https://vt.tiktok.com/ZSabc/', 'TIKTOK', '08'], ['https://www.threads.net/@a/post/B', 'THREADS', '09'],
  ];
  for (const [sourceUrl, source, n] of cases) {
    const created = await create({ sourceUrl, ...bank(n) }, 201);
    assert.equal(created.body.source, source, sourceUrl);
  }
  // A stated platform must match; WEB is accepted for any page; unknown platforms are refused.
  await create({ source: 'INSTAGRAM', sourceUrl: 'https://x.com/a/status/1', ...bank('10') }, 422);
  await create({ source: 'FACEBOOK_GROUP', sourceUrl: 'https://x.com.evil.example/a', ...bank('10') }, 422);
  await create({ source: 'MYSPACE', ...bank('10') }, 422);
  assert.equal((await create({ source: 'WEB', sourceUrl: 'https://x.com/a/status/9', ...bank('11') }, 201)).body.source, 'WEB');

  // QRIS: NMID must be ID plus 13 digits, codes must parse, oversized values are refused, provider is ignored.
  const qris = value => ({ targets: [{ type: 'QRIS', value }] });
  for (const value of ['ID123', 'ID10200000000011', 'XX1020000000001', '000201010211' + 'A'.repeat(40), 'B'.repeat(1025)]) {
    await create(qris(value), 422);
  }
  const withProvider = await create({ targets: [{ type: 'QRIS', provider: 'bca', value: 'ID1020000000123' }] }, 201);
  assert.deepEqual(withProvider.body.targets.map(x => [x.type, x.provider, x.identifier]), [['QRIS', null, 'ID1020000000123']]);
  // The same QRIS typed twice in one case is stored once.
  const twice = await create({ targets: [{ type: 'QRIS', value: 'ID1020000000124' }, { type: 'QRIS', value: 'id 1020 0000 00124' }] }, 201);
  assert.equal(twice.body.targets.length, 1);
  // Other target kinds keep their 40-character limit; SOCIAL is not a source target.
  await create({ targets: [{ type: 'PHONE', value: '0'.repeat(41) }] }, 422);
  await create({ targets: [{ type: 'SOCIAL', provider: 'tiktok', value: 'akun_contoh' }] }, 422);
});

test('an X case with a QRIS keeps its link private and its room, canvas and PDF name the platform', async () => {
  const evidence = await t.upload(owner, 'SOURCE');
  const created = await t.as(owner).post('/api/v1/admin/public-sources', {
    ...sourceCase([evidence]), sourceUrl: 'https://x.com/contoh_rahasia/status/1999999999999999999',
    targets: [{ type: 'QRIS', value: 'ID1020000000555' }, { type: 'BANK', provider: 'bri', value: '123456789012345' }],
  }).expect(201);
  const { qrisCrc } = await import('../dist/contracts/qris-v1.js');
  const tlv = (tag, value) => tag + String(value.length).padStart(2, '0') + value;
  const content = '000201010211' + tlv('51', tlv('00', 'ID.CO.QRIS.WWW') + tlv('02', 'ID1020000000555')) + '5204581253033605802ID' + tlv('59', 'CONTOH') + tlv('60', 'KOTA') + '6304';
  const check = await t.as(null).post('/api/v1/checks', { type: 'QRIS', payload: content + qrisCrc(content) }).expect(200);
  assert.equal(check.body.publicSources.length, 1);
  assert.equal(check.body.display.masked, 'QRIS ID••••0555');
  assert.doesNotMatch(JSON.stringify(check.body), /contoh_rahasia|x\.com/);
  const code = check.body.publicSources[0].code;

  for (const viewer of [null, member]) {
    const room = await t.as(viewer).get('/api/v1/reports/' + code).expect(200);
    assert.equal(room.body.publicSource.sourceLabel, 'X (Twitter)');
    assert.equal(room.body.publicSource.sourceUrl, null);
    assert.doesNotMatch(JSON.stringify(room.body), /contoh_rahasia|x\.com/);
    assert.deepEqual(room.body.intel.map(i => i.kind), ['REPORT', 'QRIS', 'BANK']);
  }
  assert.match((await t.as(owner).get('/api/v1/reports/' + code).expect(200)).body.publicSource.sourceUrl, /x\.com\/contoh_rahasia/);
  // Moderators still cannot open the admin list or the case.
  await t.as(moderator).get('/api/v1/admin/public-sources/' + created.body.id).expect(403);

  const job = await t.as(member).post(`/api/v1/reports/${code}/exports`).expect(202);
  await t.jobs.drain();
  const file = await t.as(member).get(`/api/v1/exports/${job.body.id}/file`).buffer(true).parse((res, cb) => {
    const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks)));
  }).expect(200);
  assert.equal(file.body.subarray(0, 5).toString(), '%PDF-');
  assert.ok(file.body.includes('x.com/contoh_rahasia'));
  const { writeFileSync } = await import('node:fs');
  if (process.env.SOURCE_PDF_OUT) writeFileSync(process.env.SOURCE_PDF_OUT, file.body);
});
