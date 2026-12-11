import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { Redis } from 'ioredis';
import request from 'supertest';
import { createApps } from '../../dist/src/app.js';
import { createChecker, identifierDigest } from '../../dist/src/checker/service.js';
import { operationsRoutes } from '../../dist/src/operations/routes.js';
import { operationsAccess } from '../../dist/src/operations/access.js';

const origin = 'http://localhost:3000';
const url = process.env.REPORT_TEST_DATABASE_URL;
const redisUrl = process.env.CHECKER_TEST_REDIS_URL;

test('moderation publication, independent sources, guest disputes, and retention', {skip: !url || !redisUrl}, async () => {
  const pool = new Pool({ connectionString: url });
  const redis = new Redis(redisUrl);
  const secret = randomBytes(32);
  const staff = randomUUID(), owner = randomUUID(), secondOwner = randomUUID(), thirdOwner = randomUUID(), other = randomUUID(), admin = randomUUID();
  const moderator = new Set([staff, owner, admin]);
  const mail = [];
  const store = { prefix:'dev/', async access() { return 'https://test.invalid/temporary'; }, async upload() {} };
  const auth = { api: { async getSession({ headers }) {
    const id = headers.get('x-qa-actor');
    return id ? { user: { id, emailVerified: true, twoFactorEnabled: moderator.has(id) }, session: { recoveryRequired: false } } : null;
  } } };
  const fakeVault = { async query(_statement, [id]) {
    return moderator.has(id) ? { rowCount: 1, rows: [{ role: id === admin ? 'SUPER_ADMIN' : 'MODERATOR' }] } : { rowCount: 0, rows: [] };
  } };
  const access = operationsAccess(redis, secret, origin, async message => mail.push(message));
  const { publicApp, internalApp } = await createApps({ checker: createChecker(pool, redis, secret),
    operationsHandler: operationsRoutes(origin, pool, fakeVault, auth, access, store),
    async ready(){}, async enqueue(){return '';} });
  await publicApp.init();
  const api = request(publicApp.getHttpServer());
  const authz = (req, actor) => req.set('Origin',origin).set('x-qa-actor',actor);
  const number = '0000000' + randomBytes(2).readUInt16BE().toString().padStart(5,'0');
  const digest = identifierDigest(secret,'BANK','bca',number);
  await pool.query("insert into checker_identifiers(id,type,namespace,digest) values($1,'BANK','bca',$2)",[randomUUID(),digest]);
  const now = new Date();
  async function prepare(actor, proofHash) {
    const id=randomUUID(), evidence=randomUUID();
    const [row] = (await pool.query(`insert into reports(id,owner_id,state,fields,target_digest,first_submitted_at)
      values($1,$2,'PENDING_REVIEW',$3,$4,now()) returning public_id`,[id,actor,
      JSON.stringify({chronology:'Synthetic report',target:{type:'BANK',namespace:'bca',masked:'••••0000'}}),digest])).rows;
    const [item] = (await pool.query(`insert into report_evidence(id,report_id,mime,size,state,quarantine_key,expires_at,sha256)
      values($1,$2,'application/pdf',72,'CLEAN',$1::uuid::text,now(),$3) returning public_id`,[evidence,id,proofHash])).rows;
    await pool.query(`insert into report_events(id,report_id,actor_id,action,version,details)
      values($1,$2,$3,'SUBMITTED',1,$4)`,[randomUUID(),id,actor,JSON.stringify({evidence:[evidence]})]);
    return { id, publicId: row.public_id, evidence: item.public_id };
  }
  const lookup = () => api.post('/api/v1/checks/bank').send({bankCode:'bca',accountNumber:number}).expect(200);
  const review = (item, version, decision, checklist) => authz(api.post('/api/v1/admin/reports/'+item.publicId+'/review'),staff)
    .send({expectedVersion:version,decision,reason:'Synthetic review reason',checklist});
  const checks = (item, sourceGroup) => ({targetEvidence:[item.evidence],fraudEvidence:[item.evidence],redactions:[],
    redactionChecked:true,sourceGroup,sourceRationale:'Synthetic source origin and independence decision'});
  try {
    const first = await prepare(owner,'a'.repeat(64));
    await api.get('/api/v1/admin/reports').expect(401);
    await authz(api.get('/api/v1/admin/reports'),other).expect(403);
    await authz(api.get('/api/v1/admin/reports/'+first.publicId),owner).expect(404);
    const missingChecklist = await review(first,1,'APPROVE').expect(422);
    assert.deepEqual(Object.keys(missingChecklist.body.fieldErrors).sort(), ['checklist.fraudEvidence', 'checklist.redactionChecked',
      'checklist.sourceGroup', 'checklist.sourceRationale', 'checklist.targetEvidence']);
    const invalidProof = await review(first,1,'APPROVE',{...checks(first,'source-one'),fraudEvidence:[randomUUID()]}).expect(422);
    assert.deepEqual(Object.keys(invalidProof.body.fieldErrors), ['checklist.fraudEvidence']);
    const malformedChecklist = await authz(api.post('/api/v1/admin/reports/'+first.publicId+'/review'),staff)
      .send({expectedVersion:1,decision:'APPROVE',reason:'',checklist:{targetEvidence:[],fraudEvidence:[],redactions:[],
        redactionChecked:false,officialReference:'https://example.invalid/source'}}).expect(422);
    assert(malformedChecklist.body.fieldErrors.reason);
    assert(malformedChecklist.body.fieldErrors['checklist.officialScope']);
    assert(malformedChecklist.body.fieldErrors['checklist.redactionChecked']);
    assert.equal((await lookup()).body.status,'NO_REPORTS_FOUND');
    const transferOnly = await prepare(randomUUID(),'7'.repeat(64));
    await review(transferOnly,1,'APPROVE',{...checks(transferOnly,'transfer-only'),fraudEvidence:[]}).expect(422);
    assert.equal((await review(transferOnly,1,'REQUEST_EVIDENCE').expect(200)).body.state,'NEEDS_EVIDENCE');
    await review(first,1,'APPROVE',checks(first,'source-one')).expect(200);
    await review(first,1,'RESTRICT').expect(409);
    let snapshot = (await lookup()).body;
    assert.equal(snapshot.status,'REPORTED');
    assert.equal(snapshot.publications.length,1);
    const publication = snapshot.publications[0];

    const duplicate = await prepare(secondOwner,'a'.repeat(64));
    await review(duplicate,1,'APPROVE',checks(duplicate,'source-two')).expect(200);
    assert.equal((await lookup()).body.status,'REPORTED');
    const independent = await prepare(thirdOwner,'b'.repeat(64));
    await review(independent,1,'APPROVE',checks(independent,'source-three')).expect(200);
    assert.equal((await lookup()).body.status,'CORROBORATED');
    await review(independent,2,'RESTRICT').expect(200);
    assert.equal((await lookup()).body.status,'REPORTED');
    await review(independent,3,'RESTORE').expect(200);

    const guest = request.agent(publicApp.getHttpServer());
    await guest.post('/api/v1/dispute-access/challenges').set('Origin',origin).send({email:'claimant@example.invalid',publication}).expect(202);
    const token = new URL(mail[0].url).hash.slice('#token='.length);
    await guest.post('/api/v1/dispute-access/exchange').set('Origin',origin).send({token}).expect(200);
    await guest.post('/api/v1/dispute-access/exchange').set('Origin',origin).send({token}).expect(422);
    const opened = await guest.post('/api/v1/disputes').set('Origin',origin).send({publication,relationship:'OWNER',reason:'Synthetic claim'}).expect(201);
    const id = opened.body.id;
    await authz(api.get('/api/v1/disputes/'+id),other).expect(404);
    await guest.get('/api/v1/disputes/'+id+'/shared-copy').expect(404);
    const mime='image/png', uploadBytes=Buffer.from('synthetic fixture for private attachment');
    const evidenceIntent=(await guest.post('/api/v1/disputes/'+id+'/evidence').set('Origin',origin)
      .send({mime,size:uploadBytes.length}).expect(201)).body;
    await authz(api.put('/api/v1/disputes/'+id+'/evidence/'+evidenceIntent.id),other).set('Content-Type',mime).send(uploadBytes).expect(404);
    await guest.put('/api/v1/disputes/'+id+'/evidence/'+evidenceIntent.id).set('Origin',origin).set('Content-Type',mime).send(uploadBytes).expect(200);
    assert.equal((await guest.get('/api/v1/disputes/'+id).expect(200)).body.evidence[0].status,'QUEUED');
    assert.equal((await authz(api.get('/api/v1/disputes/'+id),owner).expect(200)).body.evidence.length,0);
    snapshot=(await lookup()).body;
    assert.equal(snapshot.hasActiveDispute,true);
    assert.equal(snapshot.approvedReportCount,3);
    const decide = (expectedVersion,decision,extra) => authz(api.post('/api/v1/admin/disputes/'+id+'/decision'),staff)
      .send({expectedVersion,decision,reason:'Synthetic review justification',claimantSummary:'Claimant-only note',reporterSummary:'Reporter-only note',...extra});
    await decide(1,'UPHOLD_OWNERSHIP').expect(422);
    const beforeRequest = Date.now();
    const followup = await decide(1,'REQUEST_REPORTER').expect(200);
    const deadline = Date.parse(followup.body.deadline);
    assert(deadline >= beforeRequest + 7 * 86400000);
    assert(deadline <= Date.now() + 7 * 86400000);
    const reporter = await authz(api.get('/api/v1/disputes/'+id),owner).expect(200);
    assert.equal(reporter.body.summary,'Reporter-only note');
    assert.equal((await guest.get('/api/v1/disputes/'+id).expect(200)).body.summary,'Claimant-only note');
    const {rows:[disputeEvidence]}=await pool.query("update report_evidence set state='CLEAN' where public_id=$1 returning id",[evidenceIntent.id]);
    const {rows:[shared]}=await pool.query("insert into evidence_redactions(id,evidence_id,actor_id,rectangles,state,object_key) values($1,$2,$3,'[]','READY','shared-copy-fixture') returning public_id",
      [randomUUID(),disputeEvidence.id,staff]);
    await decide(2,'REQUEST_CLAIMANT',{sharedCopy:shared.public_id}).expect(422);
    await decide(2,'REQUEST_REPORTER',{sharedCopy:shared.public_id}).expect(200);
    assert.equal((await authz(api.get('/api/v1/disputes/'+id+'/shared-copy'),owner).expect(200)).body.expiresIn,60);
    await guest.get('/api/v1/disputes/'+id+'/shared-copy').expect(404);
    await authz(api.get('/api/v1/disputes/'+id+'/shared-copy'),other).expect(404);
    const reporterEvidence = (await authz(api.post('/api/v1/disputes/'+id+'/evidence'),owner)
      .send({mime,size:uploadBytes.length}).expect(201)).body;
    const {rows:[reporterProof]} = await pool.query("update report_evidence set state='CLEAN' where public_id=$1 returning id",[reporterEvidence.id]);
    const {rows:[reporterCopy]} = await pool.query("insert into evidence_redactions(id,evidence_id,actor_id,rectangles,state,object_key) values($1,$2,$3,'[]','READY','reporter-copy-fixture') returning public_id",
      [randomUUID(),reporterProof.id,staff]);
    await decide(3,'REQUEST_CLAIMANT',{sharedCopy:reporterCopy.public_id}).expect(200);
    assert.equal((await guest.get('/api/v1/disputes/'+id+'/shared-copy').expect(200)).body.expiresIn,60);
    await authz(api.get('/api/v1/disputes/'+id+'/shared-copy'),other).expect(404);

    await decide(4,'REQUEST_REPORTER').expect(200);
    await pool.query("update disputes set reporter_deadline=now()-interval '1 day' where public_id=$1",[id]);
    assert.equal((await guest.get('/api/v1/disputes/'+id).expect(200)).body.state,'AWAITING_REPORTER');
    assert.equal((await lookup()).body.hasActiveDispute,true);
    await decide(5,'RESTRICT').expect(200);
    assert.equal((await lookup()).body.approvedReportCount,2);
    await authz(api.post('/api/v1/admin/disputes/'+id+'/decision'),owner)
      .send({expectedVersion:6,decision:'RESTORE',reason:'Conflict',claimantSummary:'Synthetic',reporterSummary:'Synthetic'}).expect(404);
    await decide(6,'RESTORE').expect(200);
    assert.equal((await lookup()).body.approvedReportCount,3);
    await decide(7,'UPHOLD_OWNERSHIP',{ownershipEvidence:reporterEvidence.id}).expect(422);
    const final = await decide(7,'UPHOLD_OWNERSHIP',{ownershipEvidence:evidenceIntent.id}).expect(200);
    assert.equal(final.body.state,'RESOLVED');
    assert.equal((await lookup()).body.hasActiveDispute,false);
    assert.equal((await lookup()).body.approvedReportCount,2);
    assert.equal((await pool.query("select actor_id from operations_audit where subject=$1 and action='DISPUTE_UPHOLD_OWNERSHIP'",[id])).rows[0]?.actor_id,staff);
    await decide(8,'DISMISS').expect(409);

    const suspended = randomUUID();
    await pool.query("insert into report_contributions(owner_id,suspended_until) values($1,now()+interval '1 day')",[suspended]);
    await authz(api.post('/api/v1/disputes'),suspended)
      .send({publication,relationship:'OTHER',reason:'Synthetic dispute by a suspended member'}).expect(201);

    const imageReport = await prepare(randomUUID(),'d'.repeat(64));
    const {rows:[image]}=await pool.query("update report_evidence set mime='image/png' where public_id=$1 returning id",[imageReport.evidence]);
    const {rows:[copy]}=await pool.query("insert into evidence_redactions(id,evidence_id,actor_id,rectangles,state,object_key) values($1,$2,$3,'[]','READY','private-redacted-fixture') returning public_id",
      [randomUUID(),image.id,staff]);
    const missingRedaction = await review(imageReport,1,'APPROVE',checks(imageReport,'image-source')).expect(422);
    assert(missingRedaction.body.fieldErrors['checklist.redactions.' + imageReport.evidence]);
    await review(imageReport,1,'APPROVE',{...checks(imageReport,'image-source'),redactions:[copy.public_id]}).expect(200);
    const {rows:[projection]}=await pool.query("select public_id from checker_publications where report_id=$1 and state='APPROVED'",[imageReport.id]);
    const evidencePath='/api/v1/publications/'+projection.public_id+'/evidence';
    await api.get(evidencePath).expect(200,[{id:copy.public_id}]);
    await api.get(evidencePath+'/'+copy.public_id).expect(302).expect('Location','https://test.invalid/temporary');

    const changedNumber=number+'0', changedDigest=identifierDigest(secret,'BANK','bca',changedNumber);
    await pool.query("insert into checker_identifiers(id,type,namespace,digest) values($1,'BANK','bca',$2)",[randomUUID(),changedDigest]);
    await pool.query("update reports set state='PENDING_REVIEW',version=3,target_digest=$2 where id=$1",[imageReport.id,changedDigest]);
    assert((await lookup()).body.publications.includes(projection.public_id));
    await api.post('/api/v1/checks/bank').send({bankCode:'bca',accountNumber:changedNumber}).expect(200,{status:'NO_REPORTS_FOUND'});
    await review(imageReport,3,'APPROVE',{...checks(imageReport,'image-source'),redactions:[copy.public_id]}).expect(200);
    assert(!(await lookup()).body.publications.includes(projection.public_id));
    assert.equal((await api.post('/api/v1/checks/bank').send({bankCode:'bca',accountNumber:changedNumber}).expect(200)).body.status,'REPORTED');
    await api.get(evidencePath+'/'+copy.public_id).expect(404);
    const official = await prepare(randomUUID(),'e'.repeat(64));
    const officialChecklist = { ...checks(official,'official-source'), officialReference:'https://authority.example.invalid/case' };
    await review(official,1,'APPROVE',officialChecklist).expect(422);
    assert.notEqual((await lookup()).body.status,'OFFICIAL_CONFIRMATION');
    await review(official,1,'APPROVE',{...officialChecklist,officialScope:'PAYMENT_IDENTIFIER'}).expect(200);
    assert.equal((await lookup()).body.status,'OFFICIAL_CONFIRMATION');
    await review(official,2,'RESTRICT').expect(200);
    assert.notEqual((await lookup()).body.status,'OFFICIAL_CONFIRMATION');
    await authz(api.get('/api/v1/admin/operations/quota'),staff).expect(403);
    const existing = (await authz(api.get('/api/v1/admin/operations/quota'),admin).expect(200)).body;
    await authz(api.patch('/api/v1/admin/operations/quota'),admin).send({expectedVersion:existing.version,reason:'Synthetic backlog test',
      policy:{...existing.policy,backlog:{limit:1,until:new Date(Date.now()+900000).toISOString()}}}).expect(200);
    await authz(api.patch('/api/v1/admin/operations/quota'),admin).send({expectedVersion:existing.version,reason:'Synthetic stale tab',policy:existing.policy}).expect(409);
    const privacy=(await authz(api.post('/api/v1/privacy/requests'),owner).send({kind:'ACCESS',explanation:'Synthetic request'}).expect(201)).body;
    await authz(api.get('/api/v1/privacy/requests/'+privacy.id),other).expect(404);
    await authz(api.post('/api/v1/admin/privacy/requests/'+privacy.id+'/decision'),admin)
      .send({expectedVersion:1,reason:'Synthetic audit reason',response:'Synthetic requester response'}).expect(200);
    const notices=(await authz(api.get('/api/v1/notifications'),owner).expect(200)).body;
    assert(notices.some(item=>item.kind==='PRIVACY_UPDATED'));
    await authz(api.patch('/api/v1/notifications/'+notices[0].id),other).send({}).expect(404);
    await authz(api.patch('/api/v1/notifications/'+notices[0].id),owner).send({}).expect(200);

    const draft = randomUUID(), held = randomUUID();
    const expire = new Date(now.getTime()+7*86400000);
    await pool.query(`insert into reports(id,owner_id,fields,expires_at,remind_at,legal_hold_at)
      values($1,$3,'{}',$4,$5,null),($2,$3,'{}',$4,$5,$5)`,[draft,held,owner,expire,now]);
    assert.equal((await pool.query('select schedule_draft_reminders($1::timestamptz) count',[now])).rows[0].count,1);
    assert.equal((await pool.query('select schedule_draft_reminders($1::timestamptz) count',[now])).rows[0].count,0);
    assert.equal((await pool.query('select expire_private_drafts($1::timestamptz) count',[now])).rows[0].count,0);
    assert.equal((await pool.query('select expire_private_drafts($1::timestamptz) count',[expire])).rows[0].count,1);
    assert.equal((await pool.query('select id from reports where id=any($1::uuid[])',[[draft,held]])).rows[0].id,held);
  } finally {
    await Promise.all([publicApp.close(), internalApp.close(), pool.end()]);
    redis.disconnect();
  }
});

test('submitted retention changes when a policy, hold, dispute, or publication changes', async () => {
  const { submittedRetention } = await import('../../dist/src/operations/retention.js');
  const changedAt = new Date('2026-12-12T00:00:00Z');
  const rejected = { state: 'REJECTED', changedAt, firstSubmittedAt: changedAt, legalHold: null, activeDispute: false, published: false };
  const policy = { version:'synthetic-v1', rejectedDays:14, retractedDays:30 };
  assert.equal(submittedRetention(rejected, policy).eligibleAt.toISOString(), '2026-12-26T00:00:00.000Z');
  assert.equal(submittedRetention({...rejected,state:'RETRACTED'},policy).eligibleAt.toISOString(), '2027-01-11T00:00:00.000Z');
  assert.equal(submittedRetention({...rejected,legalHold:changedAt},policy), null);
  assert.equal(submittedRetention({...rejected,activeDispute:true},policy), null);
  assert.equal(submittedRetention({...rejected,published:true},policy), null);
});

test('Turnstile verifies the expected action and hostname and fails closed on outages', async ({mock}) => {
  const access=operationsAccess({},randomBytes(32),origin,async()=>{},'fixture-secret');
  const validation=mock.method(globalThis,'fetch',async()=>new Response(JSON.stringify({success:true,hostname:'localhost',action:'report_submit'})));
  await access.verifyTurnstile('report_submit','fixture-token');
  await assert.rejects(access.verifyTurnstile('dispute_access','fixture-token'),{code:'CHALLENGE_REQUIRED'});
  await assert.rejects(access.verifyTurnstile('report_submit'),{code:'CHALLENGE_REQUIRED'});
  validation.mock.mockImplementation(async()=>new Response('',{status:503}));
  await assert.rejects(access.verifyTurnstile('report_submit','fixture-token'),{code:'CHALLENGE_UNAVAILABLE'});
  validation.mock.mockImplementation(async()=>{ throw new TypeError('Network unavailable'); });
  await assert.rejects(access.verifyTurnstile('report_submit','fixture-token'),{code:'CHALLENGE_UNAVAILABLE'});
  validation.mock.mockImplementation(async()=>new Response('invalid JSON'));
  await assert.rejects(access.verifyTurnstile('report_submit','fixture-token'),{code:'CHALLENGE_UNAVAILABLE'});
});

test('operation rate limits fail closed if Redis is unavailable', async () => {
  const access = operationsAccess({ async eval() { throw new Error('Redis unavailable'); } },randomBytes(32),origin,async()=>{});
  await assert.rejects(access.reserve('staff','synthetic-account',30),{code:'RATE_LIMIT_UNAVAILABLE'});
});
