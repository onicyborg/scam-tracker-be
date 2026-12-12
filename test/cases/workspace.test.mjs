import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { Pool } from 'pg';
import { io } from 'socket.io-client';
import request from 'supertest';
import { v7 } from 'uuid';
import { createApps } from '../../dist/src/app.js';
import { createAccountAuth } from '../../dist/src/auth.js';
import { caseIdentity, caseRoutes } from '../../dist/src/cases/routes.js';
import { createCases } from '../../dist/src/cases/service.js';
import { attachCaseSocket } from '../../dist/src/cases/socket.js';

const databaseUrl = process.env.CASE_TEST_DATABASE_URL;
const origin = 'http://127.0.0.1:3000';
const password = 'disposable-test-password';
const note = { kind: 'note', text: 'Catatan sumber sintetis' };
const versionError = { code: 'VERSION_CONFLICT', currentVersion: 3 };
const socketEvent = (socket, event) => once(socket, event, { signal: AbortSignal.timeout(5000) }).then(([payload]) => payload);

test('case ACL, scoped sources, snapshot conflicts, historical timeline, and live socket revocation', {
  skip: !databaseUrl, timeout: 35000,
}, async t => {
  const pool = new Pool({ connectionString: databaseUrl });
  const mail = new Map();
  const accounts = createAccountAuth(pool, {
    origin, secret: randomBytes(32).toString('hex'), emailEncryptionKey: randomBytes(32).toString('hex'),
    emailLookupKey: randomBytes(32).toString('hex'), sendEmail: async message => { mail.set(message.to, message.url); },
  });
  const identity = caseIdentity(pool, accounts.auth);
  const service = createCases(pool);
  let socketServer;
  const updates = {
    publish: id => socketServer.publish(id),
    revoke: (id, user) => socketServer.revoke(id, user),
  };
  const { publicApp, internalApp } = await createApps({
    casesHandler: caseRoutes(origin, identity, service, updates),
    async ready() {}, async enqueue(id) { return id; },
  }, accounts.handler);
  socketServer = attachCaseSocket(publicApp.getHttpServer(), origin, service, identity.identify);
  t.after(async () => {
    socketServer.close();
    await Promise.all([publicApp.close(), internalApp.close()]);
    await pool.end();
  });
  await publicApp.listen(0, '127.0.0.1');
  const api = request(publicApp.getHttpServer());
  const url = await publicApp.getUrl();
  const write = (method, path, actor, body) => api[method](path)
    .set('Cookie', actor.cookie).set('Origin', origin).send(body ?? {});
  const read = (path, actor) => api.get(path).set('Cookie', actor?.cookie ?? '');
  const clients = [];
  t.after(() => clients.forEach(client => client.disconnect()));
  function client(actor, socketOrigin = origin) {
    const socket = io(url, { transports: ['websocket'], addTrailingSlash: false, reconnection: false, autoConnect: false,
      extraHeaders: { Origin: socketOrigin, Cookie: actor?.cookie ?? '' } });
    clients.push(socket);
    return socket;
  }
  async function connect(actor) {
    const socket = client(actor);
    const connected = socketEvent(socket, 'connect');
    socket.connect();
    await connected;
    return socket;
  }
  const watch = (socket, id) => socket.timeout(4000).emitWithAck('case:watch', id);

  async function actor(phone = false) {
    const email = 'case-' + randomUUID() + '@example.invalid';
    const name = 'case-' + randomUUID().slice(-12);
    const signup = await api.post('/api/auth/sign-up/email').set('Origin', origin).send({ email, name, password }).expect(200);
    const id = signup.body.user.id;
    const link = new URL(mail.get(email));
    await api.get(link.pathname + link.search).expect(302);
    if (phone) await pool.query(
      'INSERT INTO identity_vault.verified_phones(user_id,lookup,ciphertext,verified_at) VALUES ($1,$2,$3,now())',
      [id, randomUUID(), 'fixture']);
    const login = await api.post('/api/auth/sign-in/email').set('Origin', origin).send({ email, password }).expect(200);
    return { id, name, cookie: login.headers['set-cookie'].find(value => value.includes('session_token=')).split(';')[0] };
  }

  const [owner, editor, viewer, outsider] = await Promise.all([actor(true), actor(), actor(), actor()]);
  const input = { title: 'Kasus privat', description: 'QA sintetis' };
  await write('post', '/api/v1/cases', viewer, input).expect(403, { code: 'L2_REQUIRED' });
  const { body: created } = await write('post', '/api/v1/cases', owner, input).expect(201);
  assert.equal(created.id[14], '7');
  const path = '/api/v1/cases/' + created.id;
  const canvas = path + '/canvas';
  const members = path + '/members';
  const events = path + '/events';
  assert.equal(created.version, 1);
  await read(path).expect(401);
  await read(path, outsider).expect(404);
  await api.post(members).set('Cookie', owner.cookie).set('Origin', 'https://untrusted.example.invalid').send({ alias: editor.name, role: 'editor' }).expect(403);

  const invite = async (target, role) => (await write('post', members, owner, { alias: target.name, role }).expect(200)).body;
  const invited = await invite(editor, 'editor');
  assert.equal(invited.accepted, false);
  await read(path, editor).expect(404);
  const revokedInvitation = await invite(outsider, 'viewer');
  await write('delete', members + '/' + revokedInvitation.id, owner).expect(200);
  await write('post', path + '/invitation', outsider).expect(404);
  const invitedViewer = await invite(viewer, 'viewer');
  await write('post', path + '/invitation', editor).expect(200);
  await write('post', path + '/invitation', viewer).expect(200);
  await write('post', members, editor, { alias: outsider.name, role: 'viewer' }).expect(403);
  await read(path, owner).expect(200).expect('Cache-Control', 'no-store');
  await read(path, viewer).expect(200).expect(response => assert.equal(response.body.role, 'viewer'));
  await read('/api/v1/cases', editor).expect(200).expect(response => assert(response.body.items.some(item => item.id === created.id)));

  for (const socket of [client(null), client(owner, 'https://untrusted.example.invalid')]) {
    const denied = socketEvent(socket, 'connect_error');
    socket.connect();
    await denied;
  }
  const [ownerSocket, editorSocket, viewerSocket, outsiderSocket] = await Promise.all([owner, editor, viewer, outsider].map(connect));
  for (const socket of [ownerSocket, editorSocket]) assert.deepEqual(await watch(socket, created.id), { ok: true, version: 1 });
  const presence = socketEvent(viewerSocket, 'case:presence');
  assert.deepEqual(await watch(viewerSocket, created.id), { ok: true, version: 1 });
  const joinedPresence = await presence;
  assert.equal(joinedPresence.caseId, created.id);
  assert.deepEqual(joinedPresence.members.map(member => member.alias).sort(), [owner.name, editor.name, viewer.name].sort());
  const anotherOwnerSocket = await connect(owner);
  const duplicatePresence = socketEvent(anotherOwnerSocket, 'case:presence');
  assert.deepEqual(await watch(anotherOwnerSocket, created.id), { ok: true, version: 1 });
  assert.deepEqual(await duplicatePresence, joinedPresence);
  anotherOwnerSocket.disconnect();
  assert.deepEqual(await watch(outsiderSocket, created.id), { ok: false });
  const outsiderPresence = [];
  outsiderSocket.on('case:presence', event => outsiderPresence.push(event));
  const outsiderVersions = [];
  const viewerVersions = [];
  outsiderSocket.on('case:version', event => outsiderVersions.push(event));
  viewerSocket.on('case:version', event => viewerVersions.push(event));

  const report = v7();
  const proof = v7();
  const foreign = v7();
  await pool.query('INSERT INTO reports(id, owner_id, fields) VALUES ($1,$2,$3),($4,$5,$3)', [report, editor.id, {}, foreign, outsider.id]);
  await pool.query(`INSERT INTO report_evidence(id, report_id, mime, size, state, quarantine_key, expires_at)
    VALUES ($1,$2,'image/png',42,'CLEAN',$3,now())`, [proof, report, proof]);
  const [assets] = (await pool.query(`SELECT r.public_id AS report, e.public_id AS evidence,
    (SELECT public_id FROM reports WHERE id=$2) AS foreign FROM reports r JOIN report_evidence e ON e.report_id=r.id WHERE r.id=$1`, [report, foreign])).rows;
  const addNode = (label, x = 0, sources = [note]) => ({
    type: 'addNode', value: { kind: 'BANK', label, position: { x, y: 0 }, sources },
  });
  const patch = (actor, expectedVersion, ...operations) => write('patch', canvas, actor, { expectedVersion, operations });

  await patch(viewer, 1, addNode('Ditolak')).expect(403);
  await patch(editor, 1, addNode('Sumber luar', 0, [{ kind: 'report', id: assets.foreign }])).expect(404);
  await patch(editor, 1, addNode('Sumber tidak dikenal', 0, [{ kind: 'evidence', id: randomUUID() }])).expect(404);
  const firstBroadcast = Promise.all([ownerSocket, editorSocket, viewerSocket].map(socket => socketEvent(socket, 'case:version')));
  await patch(editor, 1, addNode('Sumber A', 0, [{ kind: 'report', id: assets.report }, { kind: 'evidence', id: assets.evidence }]),
    addNode('Sumber B', 200)).expect(200, { version: 2 });
  for (const event of await firstBroadcast) assert.deepEqual(event, { caseId: created.id, version: 2 });
  const { body: v2 } = await read(canvas, editor).expect(200);
  assert.equal(v2.nodes[0].id[14], '7');
  assert.equal(v2.nodes[0].sources.length, 2);
  await read(canvas, viewer).expect(200).expect(response => {
    assert.equal(response.body.nodes[0].restrictedSources, 2);
    assert.deepEqual(response.body.nodes[0].sources, []);
    assert(!JSON.stringify(response.body).includes(assets.evidence));
  });

  const edge = { type: 'addEdge', value: { from: v2.nodes[0].id, to: v2.nodes[1].id, kind: 'PAYMENT', rationale: 'Referensi sintetis' } };
  await patch(editor, 2, { ...edge, value: { ...edge.value, to: v7() } }).expect(422);
  const v3Notice = socketEvent(ownerSocket, 'case:version');
  const race = await Promise.all([patch(editor, 2, edge), patch(owner, 2, addNode('Catatan owner', 400))]);
  assert.deepEqual(race.map(response => response.status).sort(), [200, 409]);
  assert.deepEqual(race.find(response => response.status === 409).body, versionError);
  assert.deepEqual(await v3Notice, { caseId: created.id, version: 3 });
  const { body: v3 } = await read(canvas, owner).expect(200);
  assert.equal(v3.version, 3);
  assert.equal(v3.nodes.length === 2 ? v3.edges.length : 0, v3.nodes.length === 2 ? 1 : 0);
  const missing = v3.edges.length ? addNode('Catatan owner', 400) : edge;
  await patch(owner, 3, missing).expect(200, { version: 4 });
  await read(canvas, owner).expect(200).expect(response => {
    assert.equal(response.body.nodes.length, 3);
    assert.equal(response.body.edges[0].status, 'proposal');
    assert.deepEqual(response.body.edges[0].sources, []);
    assert.equal(response.body.edges[0].restrictedSources, 0);
    assert.equal(response.body.edges.length, 1);
  });

  const event = { title: 'Kejadian A', description: 'Bukti asli tetap utuh', date: '2026-10-02', precision: 'estimated', sources: [note] };
  await write('post', events, editor, { expectedVersion: 4, event: { ...event, date: '2026-02-30' } }).expect(422);
  await write('post', events, editor, { expectedVersion: 4, event }).expect(201, { version: 5 });
  const { body: timeline } = await read(events + '?version=5', viewer).expect(200);
  assert.equal(timeline.events[0].precision, 'estimated');
  const eventPath = events + '/' + timeline.events[0].id;
  await write('patch', eventPath, editor, { expectedVersion: 5, event: { ...event, precision: 'exact' } }).expect(200, { version: 6 });
  await read(events, viewer).expect(200).expect(response => assert.equal(response.body.events[0].precision, 'exact'));
  await read(events + '?version=5', viewer).expect(200).expect(response => assert.equal(response.body.events[0].precision, 'estimated'));
  await read(path + '/history', viewer).expect(200).expect(response => {
    assert.deepEqual(response.body.items.slice(0, 2).map(item => [item.version, item.action]), [[6, 'event_updated'], [5, 'event_added']]);
  });
  const revoked = socketEvent(viewerSocket, 'case:revoked');
  await write('delete', members + '/' + invitedViewer.id, owner).expect(200);
  assert.deepEqual(await revoked, { caseId: created.id });
  await read(path, viewer).expect(404);
  await read(canvas + '?version=2', viewer).expect(404);
  await patch(viewer, 6, addNode('Akses dicabut')).expect(404);
  await write('post', path + '/invitation', viewer).expect(404);
  assert.deepEqual(await watch(viewerSocket, created.id), { ok: false });
  const deletion = socketEvent(editorSocket, 'case:version');
  await patch(owner, 6, { type: 'deleteNode', id: v2.nodes[0].id }).expect(200, { version: 7 });
  assert.deepEqual(await deletion, { caseId: created.id, version: 7 });
  assert(!viewerVersions.some(event => event.version === 7));
  assert.deepEqual(outsiderVersions, []);
  assert.deepEqual(outsiderPresence, []);
  await read(canvas, owner).expect(200).expect(response => {
    assert.equal(response.body.nodes.length, 2);
    assert.equal(response.body.edges.length, 0);
  });
  const moved = { x: 142.5, y: -31.25 };
  const moveNotice = socketEvent(editorSocket, 'case:version');
  await patch(owner, 7, { type: 'moveNode', id: v2.nodes[1].id, position: moved }).expect(200, { version: 8 });
  assert.deepEqual(await moveNotice, { caseId: created.id, version: 8 });
  await read(canvas, editor).expect(200).expect(response => {
    assert.deepEqual(response.body.nodes.find(node => node.id === v2.nodes[1].id).position, moved);
  });
  await read(canvas + '?version=4', owner).expect(200).expect(response => assert.equal(response.body.edges.length, 1));
  await pool.query("UPDATE report_evidence SET state='FAILED' WHERE id=$1", [proof]);
  await read(canvas + '?version=2', editor).expect(200).expect(response => assert.deepEqual(response.body.nodes[0].sources, [{ kind: 'report', id: assets.report }]));
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM checker_publications WHERE summary=$1', [event.title])).rows[0].count, 0);
});
