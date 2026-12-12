import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import request from 'supertest';
import { v7 } from 'uuid';
import { createApps } from '../../dist/src/app.js';
import { createCases } from '../../dist/src/cases/service.js';
import { createForum } from '../../dist/src/community/service.js';
import { createExports } from '../../dist/src/exports/service.js';
import { createIncidentMap, registerApprovedIncident, districtCatalog } from '../../dist/src/maps/service.js';
import { phase07Routes, internalExportRoutes } from '../../dist/src/phase07-routes.js';
import { drizzle } from 'drizzle-orm/node-postgres';

const databaseUrl = process.env.PHASE07_TEST_DATABASE_URL;
const origin = 'http://127.0.0.1:3037';

test('forum, public aggregate and export phase acceptance on real PostgreSQL with HTTP ACL', { skip: !databaseUrl, timeout: 30000 }, async t => {
  const pool = new Pool({connectionString:databaseUrl});
  const cases = createCases(pool);
  const forum = createForum(pool);
  const map = createIncidentMap(pool);
  const signed = [];
  const exports = createExports(pool, { prefix: 'dev/', async access(key) { signed.push(key); return 'https://signed.example.invalid/temporary'; } });
  const token = 'phase07-local-worker-token-only-for-test';
  const actors = {};
  for (const role of ['owner','editor','viewer','outsider','moderator']) {
    actors[role] = {id:v7(),profileId:randomUUID(),alias:'phase07-' + role + '-' + randomUUID().slice(-7),verified:true};
    const actor = actors[role];
    await pool.query(`insert into identity_vault.users(id, public_id, name, email, email_ciphertext, email_verified, email_verified_at)
      values ($1,$2,$3,$4,'synthetic',true,now())`, [actor.id,actor.profileId,actor.alias,actor.id + '@example.invalid']);
    await pool.query(`insert into identity_vault.verified_phones(user_id, lookup, ciphertext, verified_at) values ($1,$2,'synthetic',now())`, [actor.id,actor.id]);
  }
  await pool.query("insert into identity_vault.staff_roles(user_id,role) values ($1,'MODERATOR')", [actors.moderator.id]);
  const auth = { api: { async getSession({ headers }) {
    const actor = Object.values(actors).find(person => person.id === headers.get('cookie'));
    return actor ? { user: { id: actor.id, emailVerified: true, twoFactorEnabled: actor === actors.moderator },
      session: { recoveryRequired: false } } : null;
  } } };
  const { publicApp, internalApp } = await createApps({
    phase07Handler: phase07Routes(origin, auth, pool, forum, map, exports),
    internalExportHandler: internalExportRoutes(token, exports),
    async ready() {}, async enqueue(id) { return id; },
  });
  t.after(async () => { await Promise.all([publicApp.close(),internalApp.close()]); await pool.end(); });
  await Promise.all([publicApp.init(),internalApp.init()]);
  const api = request(publicApp.getHttpServer());
  const internal = request(internalApp.getHttpServer());
  const { owner, editor, viewer, outsider, moderator } = actors;
  const req = (method, path, actor, data) => api[method]('/api/v1' + path)
    .set('Cookie',actor?.id ?? '').set('Origin',origin).send(data ?? {});
  const runner = (id, action, data = {}) => internal.post('/internal/exports/' + id + '/' + action)
    .set('Authorization','Bearer ' + token).send(data);
  const caseId = (await cases.create(owner,{ title:'Nama privat sintetis',description:'Tidak dipublikasikan' })).id;
  for (const [member,role] of [[editor,'editor'],[viewer,'viewer']]) {
    await cases.invite(owner.id,caseId,role,async()=>member,v7());
    await cases.accept(member.id,caseId,v7());
  }
  const start = (actor, title, body, caseId, quoteId) => req('post','/threads',actor,{title,body,caseId,quoteId});
  const comment = (actor,id,body,quoteId) => req('post','/threads/' + id + '/posts',actor,{body,quoteId});
  const revise = (actor,id,expectedVersion,title,body) => req('patch','/posts/' + id,actor,{expectedVersion,title,body});
  const decide = (id, expectedVersion, decision) => req('post','/admin/forum/' + id + '/review',moderator,
    {expectedVersion,decision,reason:'Uji moderasi sintetis'});

  await t.test('forum publication, comment and quote checks, report abuse, and private case ACL', async () => {
    const safe = (await start(owner,'Panduan komunitas','Periksa tujuan pembayaran sebelum menyetujui transaksi.').expect(201)).body;
    assert.equal(safe.state,'VISIBLE');
    await req('get','/threads/' + safe.id).expect(200).expect(({body}) => assert.equal(body.post.title,'Panduan komunitas'));
    const pending = (await comment(editor,safe.id,'Akun itu penipu.').expect(201)).body;
    assert.equal(pending.state,'PENDING');
    await req('get','/threads/' + safe.id).expect(200).expect(({body})=> assert(!body.items.some(item=>item.id===pending.id)));
    await comment(viewer,safe.id,'Mengutip komentar tertahan.',pending.id).expect(422);
    await comment(editor,safe.id,'<img src=x onerror=alert(1)>').expect(422,{code:'FORUM_MARKUP_REJECTED'});
    await comment(editor,safe.id,'&lt;script&gt;alert(1)&lt;/script&gt;').expect(422,{code:'FORUM_MARKUP_REJECTED'});
    await comment(editor,safe.id,'Alamat rumah: Jalan Contoh 12').expect(422,{code:'FORUM_PRIVATE_DATA_REJECTED'});
    await decide(pending.id,1,'APPROVE').expect(200);
    const quote = (await comment(viewer,safe.id,'Menanggapi kutipan.',pending.id).expect(201)).body;
    assert.equal(quote.state,'PENDING');
    await req('post','/posts/' + pending.id + '/flags',viewer,{reason:'Periksa tuduhan pada komentar'}).expect(202);
    await req('get','/admin/forum',moderator).expect(200).expect(({body}) => {
      assert(body.items.some(item=>item.id===pending.id&&item.flags===1));
      assert(body.items.some(item=>item.id===quote.id&&item.state==='PENDING'));
    });
    await req('get','/admin/forum',editor).expect(403);
    const newer = (await revise(owner,safe.id,1,'Perubahan', 'Ada penipuan baru.').expect(200)).body;
    assert.equal(newer.state,'PENDING');
    await req('get','/threads/' + safe.id).expect(200).expect(({body})=>assert.equal(body.post.version,1));
    await decide(safe.id,2,'REJECT').expect(200);
    await req('get','/threads/' + safe.id).expect(200).expect(({body})=>assert.equal(body.post.version,1));
    await revise(owner,safe.id,2,'Revisi ketiga','Insiden penipuan memerlukan peninjauan.').expect(200);
    await decide(safe.id,3,'HIDE').expect(200);
    await decide(safe.id,3,'APPROVE').expect(200);
    await req('get','/threads/' + safe.id).expect(404);
    await decide(safe.id,3,'RESTORE').expect(200);
    await req('get','/threads/' + safe.id).expect(200).expect(({body})=>assert.equal(body.post.version,3));

    const privateThread = (await start(editor,'Rapat kasus','Bahas jadwal diskusi.',caseId).expect(201)).body;
    await req('get','/threads/' + privateThread.id,viewer).expect(200);
    await req('get','/threads/' + privateThread.id,outsider).expect(404);
    await req('get','/threads?caseId=' + caseId,outsider).expect(404);
    await req('get','/admin/forum/' + privateThread.id,moderator).expect(404);
    await req('get','/threads').expect(200).expect(({body})=>assert(!body.items.some(item=>item.id===privateThread.id)));
    await start(owner,'Kutip lintas ruang','isi',undefined,privateThread.id).expect(422);
  });

  const account = v7();
  await pool.query(`insert into checker_identifiers(id,type,namespace,digest) values ($1,'BANK','bca',$2)`,[account,randomUUID()]);
  async function makeReport(first, status = 'APPROVED') {
    const id = v7(), proof = v7(), publication = v7(), publicId = randomUUID();
    await pool.query(`insert into reports(id,public_id,owner_id,state,fields) values ($1,$2,$3,'APPROVED','{}')`,[id,publicId,editor.id]);
    await pool.query(`insert into report_reviews(id,report_id,actor_id,report_version,decision,reason,created_at)
      values ($1,$2,$3,1,'APPROVE','QA', $4)`,[proof,id,moderator.id,first]);
    await pool.query(`insert into checker_publications(id,identifier_id,report_id,approval_review_id,state,summary,reviewed_at)
      values ($1,$2,$3,$4,$5,'Ringkasan sintetis',now())`,[publication,account,id,proof,status]);
    await drizzle(pool).transaction(tx => registerApprovedIncident(tx,id,moderator.id));
    return { id, publicId, proof, publication };
  }

  await t.test('district period uses earliest approval; moderator groups cases and private coordinates never reach public map', async () => {
    const districts = districtCatalog;
    assert.equal(districts.length,514);
    const a=districts[0].code,b=districts[1].code,c=districts[2].code;
    const count = (result, code) => result.regions.find(region => region.code === code)?.count ?? 0;
    const priorRecent = await map.aggregate('90d');
    const priorAll = await map.aggregate('all');
    const now = new Date();
    const recent = new Date(now.getTime() - 3*86400000), old = new Date(now.getTime() - 120*86400000);
    const r1=await makeReport(old),r2=await makeReport(recent),r3=await makeReport(recent);
    const r4=await makeReport(recent),r5=await makeReport(recent,'RESTRICTED'),r6=await makeReport(recent);
    const assign = (reports,district,incidentId) => req('post','/admin/map/incidents',moderator,
      {reports:reports.map(r=>r.publicId),district,reason:'Penetapan wilayah QA',incidentId});
    const group=(await assign([r1,r2,r3],a).expect(200)).body;
    await assign([r4],a).expect(200);
    await assign([r5],c).expect(200);
    const recentMap=(await req('get','/map/aggregates').expect(200)).body;
    assert.equal(recentMap.period,'90d');
    assert.equal(count(recentMap,a),count(priorRecent,a)+1);
    assert.equal(count(recentMap,c),count(priorRecent,c));
    assert(recentMap.unknown>=1);
    const all=(await req('get','/map/aggregates?period=all').expect(200)).body;
    assert.equal(count(all,a),count(priorAll,a)+2);
    await assign([r1,r2,r3],b,group.id).expect(200);
    const moved = (await req('get','/map/aggregates?period=all').expect(200)).body;
    assert.equal(count(moved,a),count(priorAll,a)+1);
    assert.equal(count(moved,b),count(priorAll,b)+1);
    await pool.query("update checker_publications set state='WITHDRAWN' where id=any($1::uuid[])",[[r1.publication,r2.publication]]);
    assert.equal(count(await map.aggregate('all'),b),count(priorAll,b)+1);
    await pool.query("update checker_publications set state='WITHDRAWN' where id=$1",[r3.publication]);
    assert.equal(count(await map.aggregate('all'),b),count(priorAll,b));
    await pool.query("update checker_publications set state='APPROVED',reviewed_at=now() where id=$1",[r1.publication]);
    assert.equal(count(await map.aggregate('90d'),b),count(priorRecent,b));
    await req('post','/cases/' + caseId + '/locations',editor,{ district:a,precision:'estimated',source:'Alamat privat sintetis',latitude:-6.321456,longitude:106.333221 }).expect(201);
    await req('get','/cases/' + caseId + '/locations',viewer).expect(200).expect(({body})=>assert.equal(body.items[0].latitude,-6.321456));
    await req('get','/cases/' + caseId + '/locations',outsider).expect(404);
    await req('post','/cases/' + caseId + '/locations',viewer,{district:null,precision:'unknown',source:'Belum ada bukti'}).expect(403);
    const publicBody=JSON.stringify((await req('get','/map/aggregates?period=all').expect(200)).body);
    for (const blocked of [r1.publicId,r6.publicId,'Alamat privat','-6.321456','106.333221','latitude','caseId']) assert(!publicBody.includes(blocked));
  });

  await t.test('exports pin snapshots, redact data, enforce original ACL throughout, and audit', async () => {
    const report=await makeReport(new Date());
    const evidence=v7(), evidenceId=randomUUID(), redactionId=randomUUID();
    await pool.query(`insert into report_evidence(id,public_id,report_id,mime,size,state,quarantine_key,expires_at,original_key,sha256)
      values ($1,$2,$3,'image/png',1024,'CLEAN',$4,now(),'dev/originals/fixture',$5)`,[evidence,evidenceId,report.id,evidence,'a'.repeat(64)]);
    await pool.query(`insert into evidence_redactions(id,public_id,evidence_id,actor_id,rectangles,state,object_key)
      values ($1,$2,$3,$4,'[]','READY','dev/derivatives/fixture')`,[v7(),redactionId,evidence,moderator.id]);
    await pool.query("update report_reviews set checklist=$1 where id=$2",[{redactions:[redactionId]},report.proof]);
    await cases.editCanvas(editor.id,caseId,{expectedVersion:1,operations:[{type:'addNode',value:{
      kind:'BANK',label:'Nama privat sintetis',position:{x:1,y:2},sources:[{kind:'evidence',id:evidenceId}]}}]});
    await cases.addEvent(editor.id,caseId,{expectedVersion:2,event:{title:'Nama privat lagi',description:'detail',
      date:'2026-11-01',precision:'estimated',sources:[{kind:'note',text:'sumber privat'}]}});
    const endpoint='/cases/' + caseId + '/exports';
    const create = (actor,overrides={}) => req('post',endpoint,actor,{version:3,format:'json',requestKey:randomUUID(),...overrides});
    const grant = (actor,target,enabled) => req('post','/cases/' + caseId + '/export-permissions',actor,{memberId:target.profileId,enabled});
    const originals={originals:true,evidenceIds:[evidenceId]};
    await create(outsider).expect(404);
    await grant(editor,editor,true).expect(403);
    await create(editor,originals).expect(403);
    await grant(owner,editor,true).expect(200);
    await grant(owner,viewer,true).expect(200);
    await create(viewer,originals).expect(403);
    const requestKey=randomUUID();
    const redacted=(await create(viewer,{requestKey}).expect(202)).body;
    await create(viewer,{requestKey}).expect(202).expect(({body})=>assert.equal(body.id,redacted.id));
    await create(viewer,{requestKey,format:'pdf'}).expect(409);
    await internal.post('/internal/exports/' + redacted.id + '/claim').send({}).expect(403);
    const proof=(await runner(redacted.id,'claim').expect(200)).body;
    assert.equal(proof.data.version,3);
    assert.equal(proof.data.rows[1].status,'Perkiraan');
    assert(!JSON.stringify(proof.data).includes('Nama privat'));
    assert.equal(proof.data.evidence[0].key,'dev/derivatives/fixture');
    await runner(redacted.id,'finish',{succeeded:true}).expect(200,{status:'READY'});
    await runner(redacted.id,'claim').expect(200,{render:false});
    const real=(await create(editor,originals).expect(202)).body;
    const originalProof=(await runner(real.id,'claim').expect(200)).body;
    assert.equal(originalProof.data.evidence[0].key,'dev/originals/fixture');
    await runner(real.id,'finish',{succeeded:true}).expect(200,{status:'READY'});
    await req('post','/exports/' + real.id + '/download',viewer,{}).expect(404);
    await req('post','/exports/' + real.id + '/download',editor,{}).expect(200).expect(({body})=>assert.equal(body.expiresIn,60));
    assert(signed[0].startsWith('dev/exports/'));
    const waiting=(await create(editor,originals).expect(202)).body;
    await grant(owner,editor,false).expect(200);
    await runner(waiting.id,'claim').expect(200,{render:false});
    await req('post','/exports/' + real.id + '/download',editor,{}).expect(403);
    await cases.revoke(owner.id,caseId,viewer.profileId,v7());
    await req('post','/exports/' + redacted.id + '/download',viewer,{}).expect(404);
    const {rows}=await pool.query("select action,count(*)::int as count from operations_audit where subject=any($1::uuid[]) group by action",[[real.id,caseId]]);
    assert(rows.some(x=>x.action==='EXPORT_DOWNLOAD'&&x.count===1));
    assert(rows.some(x=>x.action==='EXPORT_ORIGINAL_PERMISSION'&&x.count===3));
  });
});
