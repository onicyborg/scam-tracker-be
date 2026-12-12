import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import request from 'supertest';
import { createAccountAuth } from '../../dist/src/auth.js';
import { createApps } from '../../dist/src/app.js';
import { createReports, dailyWindow, dailyLimit } from '../../dist/src/reports/service.js';
import { reportRoutes } from '../../dist/src/reports/routes.js';
import { createReviews } from '../../dist/src/operations/reviews.js';

const databaseUrl = process.env.REPORT_TEST_DATABASE_URL;
const origin = 'http://127.0.0.1:3000';
const password = 'disposable-test-password';

test('quota uses Jakarta calendar and eligible tier thresholds', () => {
  const now = new Date('2026-12-12T16:59:59Z');
  assert.deepEqual(dailyWindow(now), { day:'2026-12-12', resetAt:'2026-12-12T17:00:00.000Z' });
  assert.equal(dailyWindow(new Date('2026-12-12T17:00:00Z')).day, '2026-12-13');
  assert.equal(dailyLimit(now, new Date(now.getTime() - 60 * 86400000), 5), 10);
  assert.equal(dailyLimit(now, new Date(now.getTime() - 60 * 86400000), 4), 5);
  assert.equal(dailyLimit(now, new Date(now.getTime() - 14 * 86400000), 1), 5);
  assert.equal(dailyLimit(now, new Date(now.getTime() - 14 * 86400000 + 1), 1), 2);
});

test('private reports, evidence ownership, transactional quota and replay', { skip: !databaseUrl }, async () => {
  const pool = new Pool({ connectionString: databaseUrl });
  const mail = new Map();
  const accounts = createAccountAuth(pool, {
    origin, secret: randomBytes(32).toString('hex'), emailEncryptionKey: randomBytes(32).toString('hex'),
    emailLookupKey: randomBytes(32).toString('hex'), sendEmail: async message => { mail.set(message.to,message.url); },
  });
  const objects = new Map();
  let storageAvailable = true;
  const storage = {
    prefix: 'dev/',
    async upload(key,mime,bytes) {
      if (!storageAvailable) throw new Error('Storage unavailable');
      objects.set(key,{mime,bytes});
    },
    async access() { return 'https://storage.example.invalid/temporary'; },
  };
  let now = new Date('2026-12-12T16:59:59Z');
  const service = createReports(pool, storage, randomBytes(32), () => now);
  const { publicApp, internalApp } = await createApps({
    reportsHandler: reportRoutes(origin, accounts.auth, pool, service),
    async ready() {}, async enqueue(id) { return id; },
  }, accounts.handler);
  await publicApp.init();
  const api = request(publicApp.getHttpServer());
  const post = (path,cookie) => api.post(path).set('Origin',origin).set('Cookie',cookie ?? '');
  async function createAccount(verifiedPhone = true) {
    const email = 'report-' + randomUUID() + '@example.invalid';
    const name = 'qa-' + randomUUID().slice(-12);
    const signup = await post('/api/auth/sign-up/email').send({email,password,name}).expect(200);
    const link = new URL(mail.get(email));
    await api.get(link.pathname + link.search).expect(302);
    const user = signup.body.user.id;
    if (verifiedPhone) await pool.query(
      'INSERT INTO identity_vault.verified_phones(user_id, lookup, ciphertext, verified_at) VALUES ($1,$2,$3,now())',
      [user,randomUUID(),'fixture']);
    const login=await post('/api/auth/sign-in/email').send({email,password}).expect(200);
    return { user, cookie:login.headers['set-cookie'].find(value=>value.includes('session_token=')).split(';')[0] };
  }
  const payload = {
    category:'SALE', relationship:'DIRECTLY_AFFECTED', chronology:'Kronologi sintetis',
    loss:'NO_MONETARY_LOSS', target:{type:'BANK',provider:'bca',value:'0000000000'},
  };
  const submit = (user,id,key=randomUUID(), expectedVersion=1) => post('/api/v1/reports/'+id+'/submit',user.cookie)
    .set('Idempotency-Key',key).send({expectedVersion,agreementVersion:'report-v1'});
  async function addEvidence(actor, id, clean = true) {
    const file = Buffer.from('synthetic fixture');
    const intent = await post('/api/v1/evidence/uploads',actor.cookie).send({reportId:id,mime:'image/png',size:file.length}).expect(201);
    await api.put(intent.body.uploadUrl).set('Origin',origin).set('Cookie',actor.cookie).set('Content-Type','image/png').send(file).expect(200);
    await post('/api/v1/evidence/'+intent.body.id+'/complete',actor.cookie).send({}).expect(200);
    await post('/api/v1/evidence/'+intent.body.id+'/complete',actor.cookie).send({}).expect(200);
    const result = await pool.query("SELECT count(*)::int AS count FROM report_outbox o JOIN report_evidence e ON e.id=o.resource_id WHERE e.public_id=$1 AND o.topic='EVIDENCE_SCAN'",[intent.body.id]);
    assert.equal(result.rows[0].count,1);
    if (clean) await pool.query("UPDATE report_evidence SET state='CLEAN', original_key='fixture' WHERE public_id=$1",[intent.body.id]);
    return intent.body.id;
  }

  try {
    const actor=await createAccount();
    const outsider=await createAccount(false);
    await post('/api/v1/reports',outsider.cookie).send(payload).expect(403);
    await post('/api/v1/reports',actor.cookie).send({chronology:' '}).expect(422);
    const draft=(await post('/api/v1/reports',actor.cookie).send({chronology:'draft parsial'}).expect(201)).body;
    assert.equal(new Date(draft.expiresAt).getTime()-now.getTime(),90*86400000);
    await api.get('/api/v1/reports/'+draft.id).expect(401);
    await api.get('/api/v1/reports/'+draft.id).set('Cookie',outsider.cookie).expect(404);
    const denied=await submit(actor,draft.id).expect(422);
    assert(denied.body.fieldErrors.evidence && denied.body.fieldErrors.target);
    const preliminary=await api.get('/api/v1/reports/'+draft.id).set('Cookie',actor.cookie).expect(200);
    assert.equal(preliminary.body.fields.chronology,'draft parsial');
    assert.equal(preliminary.body.version,1);
    const editTime = new Date(now.getTime() + 86400000);
    const initialTime = now;
    now = editTime;
    const edited = await api.patch('/api/v1/reports/'+draft.id).set('Origin',origin).set('Cookie',actor.cookie)
      .send({expectedVersion:1,fields:{chronology:'Draft sintetis diperbarui'}}).expect(200);
    now = initialTime;
    assert.equal(Date.parse(edited.body.expiresAt), editTime.getTime() + 90 * 86400000);
    const {rows:[draftSchedule]} = await pool.query('select remind_at from reports where public_id=$1',[draft.id]);
    assert.equal(draftSchedule.remind_at.getTime(), editTime.getTime() + 83 * 86400000);
    const unavailable = await post('/api/v1/evidence/uploads',actor.cookie).send({reportId:draft.id,mime:'image/png',size:3}).expect(201);
    storageAvailable = false;
    await api.put(unavailable.body.uploadUrl).set('Origin',origin).set('Cookie',actor.cookie)
      .set('Content-Type','image/png').send(Buffer.from('png')).expect(503);
    await post('/api/v1/evidence/'+unavailable.body.id+'/complete',actor.cookie).send({}).expect(409);
    const untouched = await api.get('/api/v1/evidence/'+unavailable.body.id+'/status').set('Cookie',actor.cookie).expect(200);
    assert.equal(untouched.body.status,'AWAITING_UPLOAD');
    storageAvailable = true;

    const full=async (fields=payload)=>(await post('/api/v1/reports',actor.cookie).send(fields).expect(201)).body;
    const invalid = await full({...payload,loss:'KNOWN_AMOUNT',amountMinor:'0',currency:'IDR'});
    await addEvidence(actor,invalid.id);
    assert((await submit(actor,invalid.id).expect(422)).body.fieldErrors.amountMinor);
    await post('/api/v1/reports',actor.cookie).send({...payload,loss:'UNKNOWN_AMOUNT',amountMinor:'100'}).expect(422);

    const report=await full();
    const unsubmittedTarget=await pool.query(`SELECT i.id FROM reports r
      JOIN checker_identifiers i ON i.digest=r.target_digest WHERE r.public_id=$1`,[report.id]);
    assert.equal(unsubmittedTarget.rowCount,0);
    const item=await addEvidence(actor,report.id,false);
    await api.get('/api/v1/evidence/'+item+'/access').set('Cookie',actor.cookie).expect(404);
    await api.get('/api/v1/evidence/'+item+'/status').set('Cookie',outsider.cookie).expect(404);
    await api.get('/api/v1/evidence/'+item+'/status').expect(401);
    await api.get('/api/v1/admin/evidence/'+item+'/preview').set('Cookie',actor.cookie).expect(403);
    await submit(actor,report.id).expect(422);
    await pool.query("UPDATE report_evidence SET state='CLEAN', original_key='fixture' WHERE public_id=$1",[item]);
    const oldAgreement=await post('/api/v1/reports/'+report.id+'/submit',actor.cookie).set('Idempotency-Key',randomUUID())
      .send({expectedVersion:1,agreementVersion:'old-version'}).expect(422);
    assert.equal(oldAgreement.body.code,'AGREEMENT_REQUIRED');
    const key=randomUUID();
    const first=await submit(actor,report.id,key).expect(200);
    assert.equal(first.body.state,'PENDING_REVIEW');
    assert.equal(first.body.version,2);
    assert.ok(first.body.caseId);
    const replay = await submit(actor,report.id,key).expect(200);
    assert.deepEqual(replay.body, first.body);
    const room = await pool.query(`select m.role, m.accepted, s.content, p.case_id
      from case_members m join canvas_snapshots s using (case_id)
      join forum_posts p on p.id=m.case_id
      where m.case_id=$1 and m.user_id=$2 and s.version=1`, [first.body.caseId, actor.user]);
    assert.equal(room.rowCount, 1);
    assert.equal(room.rows[0].role, 'owner');
    assert.equal(room.rows[0].accepted, true);
    assert.equal(room.rows[0].content.nodes.length, 1);
    assert.deepEqual(room.rows[0].content.nodes[0].sources, [{kind:'report', id:report.id}]);
    const addition=await addEvidence(actor,report.id);
    assert.notEqual(addition,item);
    const reloaded=await api.get('/api/v1/reports/'+report.id).set('Cookie',actor.cookie).expect(200);
    assert.deepEqual(reloaded.body.evidence.map(item=>item.status),['CLEAN','CLEAN']);

    const second=await full({...payload,loss:'UNKNOWN_AMOUNT'});
    const third=await full({...payload,loss:'KNOWN_AMOUNT',amountMinor:'5000',currency:'IDR'});
    await Promise.all([addEvidence(actor,second.id),addEvidence(actor,third.id)]);
    const parallel=await Promise.all([submit(actor,second.id),submit(actor,third.id)]);
    assert.deepEqual(parallel.map(x=>x.status).sort(),[200,429]);
    assert.equal(parallel.find(x=>x.status===429).body.resetAt,'2026-12-12T17:00:00.000Z');
    now=new Date('2026-12-12T17:00:00Z');
    assert.deepEqual((await submit(actor,report.id,key).expect(200)).body,first.body);
    await submit(actor,report.id,key,2).expect(409);
    const staff = { id: randomUUID(), requestId: randomUUID(), role: 'MODERATOR' };
    const {rows:[redaction]} = await pool.query(`
      insert into evidence_redactions(id,evidence_id,actor_id,rectangles,state,object_key)
      select $1,id,$2,'[]','READY','public-redaction-fixture' from report_evidence where public_id=$3
      returning public_id`, [randomUUID(),staff.id,item]);
    const approval = await createReviews(pool).decide(staff, report.id, {
      expectedVersion:2, decision:'APPROVE', reason:'Synthetic publication review',
      checklist:{ targetEvidence:[item], fraudEvidence:[item], redactionChecked:true,
        redactions:[redaction.public_id], sourceGroup:'synthetic-report-workflow', sourceRationale:'Synthetic independent source' },
    });
    assert.equal(approval.state,'APPROVED');
    const approvedProjection = await pool.query(`
      select p.state, s.agreement_version from checker_publications p
      join reports r on r.id=p.report_id join report_submissions s on s.owner_id=r.owner_id and s.key=$2
      where r.public_id=$1`,[report.id,key]);
    assert.deepEqual(approvedProjection.rows,[{ state:'APPROVED', agreement_version:'report-v1' }]);
    await post('/api/v1/reports/'+report.id+'/withdraw',actor.cookie).send({expectedVersion:approval.version,reason:'fixture withdrawal'}).expect(200);
    await api.get('/api/v1/evidence/'+item+'/access').set('Cookie',actor.cookie).expect(404);
    const publication = await pool.query('SELECT p.state FROM checker_publications p JOIN reports r ON p.report_id=r.id WHERE r.public_id=$1', [report.id]);
    assert.equal(publication.rows[0].state, 'WITHDRAWN');
    await pool.query('INSERT INTO report_contributions(owner_id,suspended_until) VALUES ($1,$2)',[actor.user,new Date('2026-12-13T00:00:00Z')]);
    await submit(actor,parallel[0].status===429?second.id:third.id).expect(403);

    const counts=await pool.query('SELECT count(*)::int AS count FROM report_submissions WHERE owner_id=$1',[actor.user]);
    assert.equal(counts.rows[0].count,2);
    assert.equal(objects.size,5);

    await pool.query("UPDATE identity_vault.users SET email_verified_at=$2 WHERE id=$1",[actor.user,new Date(now-61*86400000)]);
    await pool.query("UPDATE identity_vault.verified_phones SET verified_at=$2 WHERE user_id=$1",[actor.user,new Date(now-61*86400000)]);
    await pool.query("UPDATE report_contributions SET suspended_until=NULL WHERE owner_id=$1",[actor.user]);
    await pool.query(`INSERT INTO reports(id, owner_id, state, fields)
      SELECT gen_random_uuid(), $1, 'APPROVED', '{}' FROM generate_series(1,5)`,[actor.user]);
    const approved = await pool.query("SELECT id FROM reports WHERE owner_id=$1 AND state='APPROVED' LIMIT 1",[actor.user]);
    const approvalId = approved.rows[0].id;
    const setApproval = state => pool.query('UPDATE reports SET state=$2 WHERE id=$1',[approvalId,state]);
    const sendDraft = async status => {
      const draft = await full();
      await addEvidence(actor, draft.id);
      return submit(actor,draft.id).expect(status);
    };
    for (let used = 0; used < 4; used++) await sendDraft(200);
    await setApproval('RETRACTED');
    await sendDraft(200);
    await sendDraft(429);
    await setApproval('APPROVED');
    await sendDraft(200);
    await setApproval('RETRACTED');
    await sendDraft(429);
    await pool.query('UPDATE report_contributions SET override_limit=7, override_until=$2 WHERE owner_id=$1',
      [actor.user,new Date(now.getTime()+60000)]);
    await sendDraft(200);
    now=new Date(now.getTime()+60000);
    await sendDraft(429);

    await setApproval('APPROVED');
    const { initialQuota } = await import('../../dist/contracts/operations-v1.js');
    const backlogExpiry = new Date(now.getTime() + 60000);
    await pool.query(`insert into quota_policies(version, policy)
      select coalesce(max(version), 0) + 1, $1 from quota_policies`,
    [{ ...initialQuota, backlog: { limit: 7, until: backlogExpiry.toISOString() } }]);
    await sendDraft(429);
    now = backlogExpiry;
    for (let used = 0; used < 3; used++) await sendDraft(200);
    await sendDraft(429);
  } finally {
    await Promise.all([publicApp.close(), internalApp.close(), pool.end()]);
  }
});
