import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import sharp from 'sharp';
import { Pool } from 'pg';
import { createCases } from '../../dist/src/cases/service.js';
import { createForum } from '../../dist/src/community/service.js';

test('case publication, membership, message provenance and immutable official report', {skip: !process.env.CASE_TEST_DATABASE_URL}, async () => {
  const pool = new Pool({ connectionString: process.env.CASE_TEST_DATABASE_URL });
  const cases = createCases(pool);
  const photos = new Map();
  const forum = createForum(pool, {prefix:'qa/', upload:async (key,mime,bytes)=>photos.set(key,{mime,bytes}), access:async key=>key});
  const actor = alias => ({ id:randomUUID(), profileId:randomUUID(), alias, verified:true });
  const owner=actor('Pemilik'), moderator=actor('Peninjau'), contributor=actor('Peserta');
  try {
    const {id} = await cases.create(owner,{title:'Kasus sintetis',description:'Kronologi privat'});
    const report = await pool.query('insert into reports(id,owner_id,case_id,fields) values ($1,$2,$3,$4) returning id', [randomUUID(),owner.id,id,{}]);
    await pool.query('insert into forum_posts(id,case_id,author_id,alias,public_version) values ($1,$1,$2,$3,1)',[id,owner.id,owner.alias]);
    await pool.query("insert into forum_revisions(post_id,version,title,body,state) values ($1,1,'Diskusi','Pesan awal','VISIBLE')",[id]);
    await assert.rejects(cases.publicRoom(id),{code:'CASE_NOT_FOUND'});
    await assert.rejects(forum.thread(id),{code:'FORUM_NOT_FOUND'});
    await assert.rejects(cases.invite(owner.id,id,'moderator',async()=>moderator,randomUUID()),{code:'CASE_ACTIVE_MEMBER_REQUIRED'});
    await cases.invite(owner.id,id,'editor',async()=>moderator,randomUUID());
    await cases.accept(moderator.id,id,randomUUID());
    await cases.invite(owner.id,id,'moderator',async()=>moderator,randomUUID());
    const image = await sharp({create:{width:12,height:10,channels:3,background:'#0f766e'}}).png().toBuffer();
    await assert.rejects(forum.sendPhoto(contributor,id,image),{code:'CASE_NOT_FOUND'});
    await assert.rejects(forum.sendPhoto(owner,id,Buffer.from('invalid')),{code:'FORUM_PHOTO_INVALID'});
    const photo = await forum.sendPhoto(owner,id,image);
    const photoKey = await forum.photo(photo.id,moderator.id);
    assert.equal((await sharp(photos.get(photoKey).bytes).metadata()).format,'jpeg');
    await assert.rejects(forum.photo(photo.id),{code:'FORUM_NOT_FOUND'});
    const message=await forum.write(owner,{title:'',body:'Nomor rekening terkait transaksi sintetis'},null,id);
    assert.equal(message.state,'VISIBLE');
    const identifier=await pool.query("insert into checker_identifiers(id,type,namespace,digest) values ($1,'BANK','qa',$2) returning id",[randomUUID(),randomUUID()]);
    await pool.query("insert into checker_publications(id,identifier_id,report_id,state,assessment,summary,reviewed_at) values($1,$2,$3,'APPROVED','REPORTED','Ringkasan uji',now())",[randomUUID(),identifier.rows[0].id,report.rows[0].id]);
    assert.equal((await forum.thread(id)).items[0].id,message.id);
    await assert.rejects(forum.write(contributor,{title:'',body:'Sebelum diterima'},null,id),{code:'CASE_NOT_FOUND'});
    assert.equal(await forum.photo(photo.id),photoKey);
    await assert.rejects(forum.hideCaseMessage(contributor.id,photo.id,1,'Konten sensitif',randomUUID()),{code:'CASE_NOT_FOUND'});
    await forum.hideCaseMessage(moderator.id,photo.id,1,'Konten sensitif',randomUUID());
    await assert.rejects(forum.photo(photo.id),{code:'FORUM_NOT_FOUND'});
    assert.equal((await forum.thread(id)).items.some(item=>item.id===photo.id),false);
    await cases.requestJoin(contributor,id);
    await cases.decideJoin(moderator.id,id,contributor.profileId,true,randomUUID());
    const value={kind:'PHONE',label:'Nomor 081234567891',position:{x:12,y:12},sources:[{kind:'message',id:message.id}]};
    await cases.editCanvas(contributor.id,id,{expectedVersion:1,operations:[{type:'addNode',value}]});
    const node=(await cases.read(owner.id,id)).nodes[0];
    assert.equal(node.sources[0].id,message.id);
    assert.equal((await cases.publicRoom(id)).nodes[0].label,'Nomor •••• 7891');
    const review={expectedVersion:2,operations:[{type:'review',target:'node',id:node.id,status:'approved'}]};
    await assert.rejects(cases.editCanvas(contributor.id,id,review),{code:'CASE_READ_ONLY'});
    await cases.editCanvas(moderator.id,id,review);
    const document={version:0,canvasVersion:3,summary:'Ringkasan untuk pembaca',items:[node.id]};
    await assert.rejects(cases.publishDocument(contributor.id,id,document),{code:'CASE_READ_ONLY'});
    await cases.publishDocument(moderator.id,id,document);
    await assert.rejects(cases.publishDocument(owner.id,id,document),{code:'VERSION_CONFLICT'});
    assert.equal((await cases.publicRoom(id)).document.content.findings[0].status,'approved');
    await pool.query("update checker_publications set state='RESTRICTED' where report_id=$1",[report.rows[0].id]);
    await assert.rejects(cases.publicRoom(id),{code:'CASE_NOT_FOUND'});
    await assert.rejects(forum.thread(id),{code:'FORUM_NOT_FOUND'});
  } finally {await pool.end();}
});

test('original report node stays read-only while retaining position and relationships', {
  skip: !process.env.CASE_TEST_DATABASE_URL,
}, async () => {
  const pool = new Pool({ connectionString: process.env.CASE_TEST_DATABASE_URL });
  const cases = createCases(pool);
  const owner = { id: randomUUID(), profileId: randomUUID(), alias: 'Pemilik node pusat', verified: true };
  try {
    const { id } = await cases.create(owner, { title: 'Kasus node pusat', description: 'Data sintetis' });
    const reportId = randomUUID();
    await pool.query('INSERT INTO reports(id, public_id, owner_id, case_id, fields) VALUES ($1, $2, $3, $4, $5)',
      [randomUUID(), reportId, owner.id, id, {}]);
    const root = {
      id: randomUUID(), kind: 'EVENT', label: 'Node dari laporan awal',
      position: { x: 0, y: 0 }, status: 'proposal', sources: [{ kind: 'report', id: reportId }],
    };
    await pool.query('UPDATE canvas_snapshots SET content = $2 WHERE case_id = $1 AND version = 1',
      [id, { nodes: [root], edges: [], events: [] }]);

    const apply = (expectedVersion, ...operations) => cases.editCanvas(owner.id, id, { expectedVersion, operations });
    const related = {
      kind: 'EVENT', label: 'Kejadian lanjutan', position: { x: 300, y: 0 }, sources: root.sources,
    };
    await apply(1, { type: 'addNode', value: related });
    const state = await cases.read(owner.id, id);
    const secondary = state.nodes.find(node => node.id !== root.id);
    assert.equal(state.nodes.find(node => node.id === root.id).isRoot, true);
    assert.equal(secondary.isRoot, false);

    const edit = value => ({ type: 'editNode', id: root.id, value });
    await assert.rejects(apply(2, edit({ ...related, label: 'Percobaan mengubah pusat' })), { code: 'CASE_ROOT_NODE_LOCKED' });
    await assert.rejects(apply(2, { type: 'deleteNode', id: root.id }), { code: 'CASE_ROOT_NODE_LOCKED' });
    await assert.rejects(apply(2, { type: 'addSource', target: 'node', id: root.id, source: { kind: 'note', text: 'Catatan' } }),
      { code: 'CASE_ROOT_NODE_LOCKED' });
    const moved = { x: 42, y: 71 };
    await apply(2,
      { type: 'moveNode', id: root.id, position: moved },
      { type: 'editNode', id: secondary.id, value: { ...related, label: 'Kejadian diperbarui' } },
      { type: 'addEdge', value: { from: root.id, to: secondary.id, kind: 'REFERENCES', rationale: 'Satu kasus', sources: [] } });
    const updated = await cases.read(owner.id, id);
    assert.equal(updated.version, 3);
    assert.equal(updated.nodes[0].label, root.label);
    assert.deepEqual(updated.nodes[0].position, moved);
    assert.equal(updated.nodes[1].label, 'Kejadian diperbarui');
    assert.equal(updated.edges[0].from, root.id);
  } finally {
    await pool.end();
  }
});
