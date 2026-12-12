import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { createCases } from '../../dist/src/cases/service.js';
import { createCaseMerges } from '../../dist/src/cases/merge.js';

test('both owners consent to one private room with shared archives and equal ownership', {skip: !process.env.CASE_TEST_DATABASE_URL}, async t => {
  const pool = new Pool({ connectionString: process.env.CASE_TEST_DATABASE_URL });
  t.after(() => pool.end());
  const cases = createCases(pool);
  const merges = createCaseMerges(pool);
  const staff = randomUUID();
  const actor = alias => ({id: randomUUID(), profileId: randomUUID(), alias, verified: true});
  const left = actor('Pemilik pertama'), right = actor('Pemilik kedua'), invited = actor('Anggota');
  const make = user => cases.create(user, { title:user.alias, description:'Kronologi uji gabungan' });
  const a = await make(left), b = await make(right);
  const reportId = randomUUID(), evidenceId = randomUUID(), photoId = randomUUID();
  await pool.query('insert into reports(id,owner_id,case_id,fields) values ($1,$2,$3,$4)',[reportId,right.id,b.id,{}]);
  await pool.query(`insert into report_evidence(id,public_id,report_id,mime,size,state,quarantine_key,expires_at,original_key)
    values ($1,$2,$3,'image/png',42,'CLEAN',$4,now(),'qa/original')`,[randomUUID(),evidenceId,reportId,randomUUID()]);
  await pool.query('insert into forum_posts(id,case_id,author_id,alias,public_version) values ($1,$1,$2,$3,1)',[b.id,right.id,right.alias]);
  await pool.query(`insert into forum_posts(id,case_id,thread_id,author_id,alias,public_version,photo_key)
    values ($1,$2,$2,$3,$4,1,'qa/photo')`,[photoId,b.id,right.id,right.alias]);
  await pool.query("insert into forum_revisions(post_id,version,title,body,state) values ($1,1,'','Foto transaksi sintetis','VISIBLE')",[photoId]);
  const { id } = await merges.propose(staff,a.id,b.id,'Kejadian yang sama',randomUUID());
  const decide = (user,room) => merges.decide(user.id,room.id,id,true,randomUUID());
  assert.equal((await decide(left,a)).mergedId,null);
  assert.deepEqual(await merges.origins(left.id,a.id),[]);
  await assert.rejects(decide(left,b),{code:'CASE_NOT_FOUND'});
  const [one,two] = await Promise.all([decide(right,b),decide(right,b)]);
  assert.ok(one.mergedId);
  assert.equal(one.mergedId,two.mergedId);
  const room = one.mergedId;
  for (const owner of [left,right]) {
    assert.equal((await cases.detail(owner.id,room)).role,'owner');
    assert.deepEqual((await merges.origins(owner.id,room)).map(item=>item.id).sort(),[a.id,b.id].sort());
  }
  assert.equal(await merges.asset(left.id,room,evidenceId,'evidence'),'qa/original');
  assert.equal(await merges.asset(left.id,room,photoId,'photo'),'qa/photo');
  await assert.rejects(merges.asset(invited.id,room,evidenceId,'evidence'),{code:'CASE_NOT_FOUND'});
  await pool.query('update forum_posts set hidden_at=now() where id=$1',[photoId]);
  await assert.rejects(merges.asset(left.id,room,photoId,'photo'),{code:'EVIDENCE_NOT_FOUND'});
  await assert.rejects(merges.origins(invited.id,room),{code:'CASE_NOT_FOUND'});
  await cases.invite(right.id,room,'editor',async()=>invited,randomUUID());
  await cases.accept(invited.id,room,randomUUID());
  await cases.invite(left.id,room,'moderator',async()=>invited,randomUUID());
  await assert.rejects(cases.publicRoom(room),{code:'CASE_NOT_FOUND'});
});
