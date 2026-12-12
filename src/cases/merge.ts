import { and, asc, desc, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { forumPosts, forumRevisions } from '../community/schema';
import { caseAccess, phaseAudit, type AppTx } from '../phase07-access';
import { reportEvidence, reports } from '../reports/schema';
import { ReportError } from '../reports/service';
import { canvasSnapshots, caseDocuments, caseMembers, caseMerges, investigationCases } from './schema';
import type { CaseRole } from '../../contracts/cases-v1';

const rank: Record<CaseRole, number> = { viewer: 0, editor: 1, moderator: 2, owner: 3 };
const touches = (ids: string[]) => or(inArray(caseMerges.first,ids),inArray(caseMerges.second,ids));

async function lockCases(tx: AppTx, ids: string[]) {
  const rows = await tx.select().from(investigationCases).where(inArray(investigationCases.id,ids))
    .orderBy(asc(investigationCases.id)).for('update');
  if (rows.length !== 2) throw new ReportError(422,'CASE_MERGE_PAIR_INVALID');
  return rows;
}

export function createCaseMerges(pool: Pool) {
  const db = drizzle(pool);
  return {
    async propose(actorId: string, first: string, second: string, reason: string, requestId: string) {
      return db.transaction(async tx => {
        const cases = await lockCases(tx,[first,second]);
        if (cases.some(c=>c.ownerId === actorId)) throw new ReportError(403,'CASE_MERGE_CONFLICT');
        const [existing] = await tx.select().from(caseMerges).where(and(touches([first,second]),eq(caseMerges.rejected,false)));
        if (existing) throw new ReportError(409,'CASE_MERGE_EXISTS');
        const [proposal] = await tx.insert(caseMerges).values({first,second,reason,proposer:actorId}).returning();
        await phaseAudit(tx,actorId,requestId,proposal.id,'CASE_MERGE_PROPOSED',reason,{first,second});
        return {id:proposal.id};
      });
    },
    async list(actorId: string, caseId: string) {
      return db.transaction(async tx=>{
        const {member}=await caseAccess(tx,caseId,actorId,false);
        const rows=await tx.select().from(caseMerges).where(and(touches([caseId]),eq(caseMerges.rejected,false)));
        return rows.filter(r=>member.role==='owner' || r.mergedId).map(r=>({id:r.id, reason:r.reason,
          other:r.first===caseId?r.second:r.first, approved:r.first===caseId?r.firstApproved:r.secondApproved, mergedId:r.mergedId}));
      });
    },
    async decide(actorId:string,caseId:string,id:string,approve:boolean,requestId:string) {
      return db.transaction(async tx=>{
        const [p]=await tx.select().from(caseMerges).where(eq(caseMerges.id,id)).for('update');
        if (!p || ![p.first,p.second].includes(caseId)) throw new ReportError(404,'CASE_NOT_FOUND');
        const cases=await lockCases(tx,[p.first,p.second]);
        await caseAccess(tx,caseId,actorId,true,'owner');
        if (cases.find(c => c.id === caseId)?.ownerId !== actorId) throw new ReportError(403,'CASE_MEMBER_PROTECTED');
        if (p.mergedId) return {mergedId:p.mergedId};
        if (p.rejected) throw new ReportError(409,'CASE_REQUEST_CLOSED');
        const field=caseId===p.first?'firstApproved':'secondApproved';
        const [decision]=await tx.update(caseMerges).set(approve?{[field]:true}:{rejected:true}).where(eq(caseMerges.id,id)).returning();
        await phaseAudit(tx,actorId,requestId,id,'CASE_MERGE_DECIDED',p.reason,{caseId,approve});
        if (!decision.firstApproved || !decision.secondApproved || decision.rejected) return {mergedId:null};
        const first=cases.find(c=>c.id===p.first)!;
        const [room]=await tx.insert(investigationCases).values({ownerId:first.ownerId,title:first.title,description:p.reason}).returning();
        const members=await tx.select().from(caseMembers).where(and(inArray(caseMembers.caseId,[p.first,p.second]),eq(caseMembers.accepted,true)));
        const combined=new Map<string,typeof members[number]>();
        for (const m of members) {
          const previous=combined.get(m.userId);
          if (!previous || rank[m.role]>rank[previous.role]) combined.set(m.userId,m);
        }
        await tx.insert(caseMembers).values([...combined.values()].map(m=>({...m,caseId:room.id})));
        const snapshots=await Promise.all(cases.map(async c=>{
          const [s]=await tx.select().from(canvasSnapshots).where(and(eq(canvasSnapshots.caseId,c.id),eq(canvasSnapshots.version,c.version)));
          return s.content;
        }));
        await tx.insert(canvasSnapshots).values({caseId:room.id,version:1,actorId,action:'merged',
          content:{nodes:snapshots.flatMap(s=>s.nodes),edges:snapshots.flatMap(s=>s.edges),events:snapshots.flatMap(s=>s.events)}});
        const creator=combined.get(first.ownerId)!;
        await tx.insert(forumPosts).values({id:room.id,caseId:room.id,authorId:first.ownerId,alias:creator.alias,publicVersion:1});
        await tx.insert(forumRevisions).values({postId:room.id,version:1,title:'Diskusi gabungan',body:'Kedua pemilik menyetujui penggabungan kasus.',state:'VISIBLE'});
        await tx.update(caseMerges).set({mergedId:room.id}).where(eq(caseMerges.id,id));
        return {mergedId:room.id};
      });
    },
    async origins(actorId:string,room:string) {
      return db.transaction(async tx=>{
        await caseAccess(tx,room,actorId,false);
        const [merge]=await tx.select().from(caseMerges).where(eq(caseMerges.mergedId,room));
        if (!merge) return [];
        const origins=await tx.select().from(investigationCases).where(inArray(investigationCases.id,[merge.first,merge.second]));
        return Promise.all(origins.map(async c=>{
          const messages=await tx.select({id:forumPosts.id,alias:forumPosts.alias,body:forumRevisions.body,createdAt:forumPosts.createdAt,
            quoteId:forumRevisions.quoteId,photoKey:forumPosts.photoKey}).from(forumPosts)
            .innerJoin(forumRevisions,and(eq(forumRevisions.postId,forumPosts.id),eq(forumRevisions.version,forumPosts.publicVersion)))
            .where(and(eq(forumPosts.threadId,c.id),eq(forumPosts.caseId,c.id),isNotNull(forumPosts.publicVersion),
              // Hidden posts stay unavailable through the archive as well.
              isNull(forumPosts.hiddenAt))).orderBy(asc(forumPosts.id));
          const documents=await tx.select({version:caseDocuments.version,content:caseDocuments.content,canvasVersion:caseDocuments.canvasVersion,createdAt:caseDocuments.createdAt}).from(caseDocuments)
            .where(eq(caseDocuments.caseId,c.id)).orderBy(desc(caseDocuments.version));
          const evidence=await tx.select({id:reportEvidence.publicId,mime:reportEvidence.mime}).from(reportEvidence)
            .innerJoin(reports,eq(reportEvidence.reportId,reports.id)).where(and(eq(reports.caseId,c.id),eq(reportEvidence.state,'CLEAN'),isNull(reportEvidence.disputeId)));
          return {id:c.id,title:c.title,description:c.description,documents,evidence,messages:messages.map(({photoKey,...m})=>({...m,photo:!!photoKey}))};
        }));
      });
    },
    async asset(actorId:string,room:string,id:string,kind:'photo'|'evidence') {
      return db.transaction(async tx=>{
        await caseAccess(tx,room,actorId,false);
        const [merge]=await tx.select().from(caseMerges).where(eq(caseMerges.mergedId,room));
        if (!merge) throw new ReportError(404,'CASE_NOT_FOUND');
        const ids=[merge.first,merge.second];
        const [asset]=kind==='photo' ? await tx.select({key:forumPosts.photoKey}).from(forumPosts).where(and(eq(forumPosts.id,id),
          inArray(forumPosts.caseId,ids),isNull(forumPosts.hiddenAt),isNotNull(forumPosts.publicVersion))) :
          await tx.select({key:reportEvidence.originalKey}).from(reportEvidence).innerJoin(reports,eq(reports.id,reportEvidence.reportId))
            .where(and(eq(reportEvidence.publicId,id),inArray(reports.caseId,ids),eq(reportEvidence.state,'CLEAN'),isNull(reportEvidence.disputeId)));
        if (!asset?.key) throw new ReportError(404,'EVIDENCE_NOT_FOUND');
        return asset.key;
      });
    }
  };
}
