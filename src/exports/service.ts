import { and, desc, eq, isNull, lt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import type { Queue } from 'bullmq';
import { exportJob, type ExportDocument, type ExportEvidence, type ExportFormat, type ExportSection } from '../../contracts/phase07-v1';
import type { CaseContent, Source } from '../../contracts/cases-v1';
import { canvasSnapshots, caseMembers } from '../cases/schema';
import { caseAccess, phaseAudit, type AppTx } from '../phase07-access';
import { ReportError } from '../reports/service';
import type { ReportStorage } from '../reports/storage';
import { caseExports, originalExportAcl } from './schema';

type Export = typeof caseExports.$inferSelect;
type Requester = { actor: string; requestId: string };
type Input = { version: number; format: ExportFormat; originals: boolean; evidenceIds: string[]; requestKey: string };
const archiveLifetime = 24 * 60 * 60 * 1000;
const maxAssetBytes = 25 * 1024 * 1024;

function jobView(entry: Export) {
  return { id: entry.id, version: entry.version, format: entry.format, originals: entry.originals,
    status: entry.expiresAt.getTime() <= Date.now() ? 'EXPIRED' : entry.status, createdAt: entry.createdAt, expiresAt: entry.expiresAt };
}

const evidenceRefs = (content: CaseContent) =>
  [...new Set([...content.nodes, ...content.edges, ...content.events].flatMap(item => item.sources)
    .flatMap(source => source.kind === 'evidence' ? [source.id] : []))].sort();

async function readSnapshot(tx: AppTx, caseId: string, version: number) {
  const [snapshot] = await tx.select({ content: canvasSnapshots.content }).from(canvasSnapshots)
    .where(and(eq(canvasSnapshots.caseId, caseId), eq(canvasSnapshots.version, version)));
  if (!snapshot) throw new ReportError(404, 'CASE_VERSION_NOT_FOUND');
  return snapshot.content;
}

async function originalAllowed(tx: AppTx, caseId: string, actorId: string) {
  const [permission] = await tx.select().from(originalExportAcl)
    .where(and(eq(originalExportAcl.caseId, caseId), eq(originalExportAcl.userId, actorId)));
  return !!permission;
}

async function collectEvidence(tx: AppTx, request: Pick<Export, 'originals' | 'requesterId' | 'caseId' | 'evidenceIds'>, content: CaseContent) {
  const referenced = evidenceRefs(content);
  const ids = request.originals ? request.evidenceIds : referenced;
  if (request.originals) {
    if (!await originalAllowed(tx, request.caseId, request.requesterId)) throw new ReportError(403, 'EXPORT_ORIGINAL_PERMISSION');
    if (!ids.length || !ids.every(id => referenced.includes(id))) throw new ReportError(422, 'EXPORT_EVIDENCE_SCOPE');
  }
  if (!ids.length) return [];
  const { rows } = await tx.execute<{
    id: string; owner_id: string; state: string; original_key: string | null; mime: string;
    sha256: string | null; size: number; redacted_key: string | null;
  }>(sql`
    select e.public_id::text as id, r.owner_id::text, r.state, e.original_key, e.mime, e.sha256, e.size,
      (select d.object_key from checker_publications p
        join report_reviews v on v.id = p.approval_review_id
        join evidence_redactions d on d.evidence_id = e.id
        where p.report_id = r.id and p.state = 'APPROVED' and d.state = 'READY'
          and (v.checklist->'redactions') ? d.public_id::text
        order by d.id desc limit 1) as redacted_key
    from report_evidence e join reports r on r.id=e.report_id
    where e.public_id in (${sql.join(ids.map(id => sql`${id}::uuid`), sql`, `)})
      and e.state = 'CLEAN' and e.dispute_id is null
    order by e.public_id
  `);
  const eligible = rows.filter(row => row.state !== 'RETRACTED' && row.sha256
    && (request.originals ? row.owner_id === request.requesterId && row.original_key
      : row.redacted_key || row.owner_id === request.requesterId));
  if (request.originals && eligible.length !== ids.length) throw new ReportError(403, 'EXPORT_EVIDENCE_UNAVAILABLE');
  if (request.originals && eligible.reduce((sum, row) => sum + row.size, 0) > maxAssetBytes) {
    throw new ReportError(422, 'EXPORT_SIZE_LIMIT');
  }

  return eligible.map((row): ExportEvidence => ({
    id: row.id, sha256: row.sha256!, mime: request.originals ? row.mime : 'image/png',
    key: request.originals ? row.original_key : row.redacted_key, redacted: !request.originals,
  }));
}

function exportDocument(request: Export, content: CaseContent, title: string, evidence: ExportEvidence[]): ExportDocument {
  const findingStatus = { proposal: 'Proposal', approved: 'Disetujui', clarification: 'Perlu klarifikasi' };
  const rows: ExportSection[] = [];
  const nodeIds = new Map(content.nodes.map((node, index) => [node.id, 'N' + (index + 1)]));
  const sources = (items: Source[]) => items.map(source => {
    if (source.kind === 'evidence') {
      const found = evidence.findIndex(item => item.id === source.id);
      return found === -1 ? 'Bukti terbatas' : 'Bukti ' + (found + 1);
    }
    if (source.kind === 'message') return 'Pesan diskusi kasus';
    if (source.kind === 'report') return 'Rujukan laporan';
    return request.originals && 'text' in source ? source.text : 'Catatan disamarkan';
  }).join(' | ');
  content.nodes.forEach(node => rows.push({ id: nodeIds.get(node.id)!, kind: node.kind,
    label: request.originals ? node.label : '', status: findingStatus[node.status], date: '', from: '', to: '', x: node.position.x, y: node.position.y, sources: sources(node.sources) }));
  content.edges.forEach((edge, index) => rows.push({ id: 'R' + (index + 1), kind: edge.kind,
    label: request.originals ? edge.rationale : '', status: findingStatus[edge.status], date: '',
    from: nodeIds.get(edge.from) ?? '', to: nodeIds.get(edge.to) ?? '', sources: sources(edge.sources) }));
  const dates = [...content.events].sort((a, b) => (a.date ?? '9999').localeCompare(b.date ?? '9999') || a.id.localeCompare(b.id));
  dates.forEach((event, index) => rows.push({ id: 'K' + (index + 1), kind: 'Kejadian',
    label: request.originals ? [event.title, event.description].filter(Boolean).join(' · ') : '',
    status: { exact: 'Pasti', estimated: 'Perkiraan', unknown: 'Belum diketahui' }[event.precision],
    date: event.date ?? '', from: '', to: '', sources: sources(event.sources) }));
  return { title: request.originals ? title : 'Dokumentasi investigasi', version: request.version,
    generatedAt: request.createdAt.toISOString(), mode: request.originals ? 'original' : 'redacted', rows, evidence };
}

export function createExports(pool: Pool, storage: ReportStorage) {
  const db = drizzle(pool);
  const object = (id: string) => storage.prefix + 'exports/' + id + '.zip';
  async function find(tx: AppTx, id: string, lock = false) {
    const select = tx.select().from(caseExports).where(eq(caseExports.id, id));
    const [entry] = lock ? await select.for('update') : await select;
    if (!entry) throw new ReportError(404, 'EXPORT_NOT_FOUND');
    return entry;
  }
  function currentPermission(tx: AppTx, entry: Export) {
    return caseAccess(tx, entry.caseId, entry.requesterId, false);
  }
  async function activeProof(tx: AppTx, entry: Export) {
    const content = await readSnapshot(tx, entry.caseId, entry.version);
    return { content, evidence: await collectEvidence(tx, entry, content) };
  }
  const proofKeys = (evidence: ExportEvidence[]) => evidence.flatMap(item => item.key ? [item.key] : []);
  function stillValid(saved: string[], current: string[]) {
    return saved.every(key => current.includes(key));
  }

  return {
    async dispatch(queue: Queue) {
      const items = await db.select({ id: caseExports.id }).from(caseExports)
        .where(and(eq(caseExports.status, 'QUEUED'), isNull(caseExports.dispatchedAt))).orderBy(caseExports.id).limit(25);
      for (const item of items) {
        await queue.add(exportJob, { id: item.id }, { jobId: item.id, attempts: 4, backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: { age: 172800 }, removeOnFail: { age: 172800 } });
        await db.update(caseExports).set({ dispatchedAt: new Date() }).where(eq(caseExports.id, item.id));
      }
    },
    create(caseId: string, context: Requester, input: Input) {
      return db.transaction(async tx => {
        await caseAccess(tx, caseId, context.actor, true);
        const [previous] = await tx.select().from(caseExports)
          .where(and(eq(caseExports.requesterId, context.actor), eq(caseExports.requestKey, input.requestKey)));
        if (previous) {
          if (previous.caseId !== caseId || previous.version !== input.version || previous.format !== input.format
            || previous.originals !== input.originals || previous.evidenceIds.join(',') !== input.evidenceIds.join(',')) {
            throw new ReportError(409, 'EXPORT_REQUEST_CONFLICT');
          }
          return jobView(previous);
        }
        const proposed = { ...input, caseId, requesterId: context.actor };
        await collectEvidence(tx, proposed, await readSnapshot(tx, caseId, input.version));
        const [entry] = await tx.insert(caseExports).values({ ...proposed, expiresAt: new Date(Date.now() + archiveLifetime) }).returning();
        await phaseAudit(tx, context.actor, context.requestId, entry.id, 'EXPORT_REQUESTED', 'Case export',
          { caseId, version: input.version, mode: input.originals ? 'original' : 'redacted', evidenceIds: input.evidenceIds });
        return jobView(entry);
      });
    },
    list(caseId: string, actor: string, cursor?: string) {
      return db.transaction(async tx => {
        await caseAccess(tx, caseId, actor, false);
        const rows = await tx.select().from(caseExports).where(and(eq(caseExports.caseId, caseId), eq(caseExports.requesterId, actor),
          cursor ? lt(caseExports.id, cursor) : undefined)).orderBy(desc(caseExports.id)).limit(31);
        const items = rows.slice(0, 30).map(jobView);
        return { items, nextCursor: rows.length > 30 ? items.at(-1)?.id : null };
      });
    },
    status(id: string, actor: string) {
      return db.transaction(async tx => {
        const entry = await find(tx, id);
        if (entry.requesterId !== actor) throw new ReportError(404, 'EXPORT_NOT_FOUND');
        await currentPermission(tx, entry);
        return jobView(entry);
      });
    },
    permissions(caseId: string, actor: string) {
      return db.transaction(async tx => {
        const { member } = await caseAccess(tx, caseId, actor, false);
        const original = await originalAllowed(tx, caseId, actor);
        if (member.role !== 'owner') return { original, grants: [] };
        const grants = await tx.select({ id: caseMembers.publicUserId }).from(originalExportAcl)
          .innerJoin(caseMembers, sql`${caseMembers.caseId} = ${originalExportAcl.caseId} and ${caseMembers.userId} = ${originalExportAcl.userId}`)
          .where(eq(originalExportAcl.caseId, caseId));
        return { original, grants: grants.map(item => item.id) };
      });
    },
    grant(caseId: string, context: Requester, target: string, enabled: boolean) {
      return db.transaction(async tx => {
        await caseAccess(tx, caseId, context.actor, true, 'owner');
        const [person] = await tx.select().from(caseMembers).where(and(eq(caseMembers.caseId, caseId),
          eq(caseMembers.publicUserId, target), eq(caseMembers.accepted, true)));
        if (!person) throw new ReportError(404, 'CASE_INVITEE_NOT_FOUND');
        if (enabled) await tx.insert(originalExportAcl).values({ caseId, userId: person.userId }).onConflictDoNothing();
        else await tx.delete(originalExportAcl).where(and(eq(originalExportAcl.caseId, caseId), eq(originalExportAcl.userId, person.userId)));
        await phaseAudit(tx, context.actor, context.requestId, caseId, 'EXPORT_ORIGINAL_PERMISSION', 'Case export permission', { member: target, enabled });
        return { enabled };
      });
    },
    async originals(caseId: string, actor: string, version: number) {
      return db.transaction(async tx => {
        await caseAccess(tx, caseId, actor, false);
        const allowed = await originalAllowed(tx, caseId, actor);
        if (!allowed) return { items: [] };
        const content = await readSnapshot(tx, caseId, version);
        const refs = evidenceRefs(content);
        const evidence = await collectEvidence(tx, { originals: false, requesterId: actor, caseId, evidenceIds: [] }, content);
        const ids = evidence.map(item => item.id).filter(id => refs.includes(id));
        if (!ids.length) return { items: [] };
        const { rows } = await tx.execute<{ id: string; mime: string }>(sql`
          select e.public_id::text as id, e.mime from report_evidence e join reports r on r.id=e.report_id
          where r.owner_id = ${actor}::uuid and r.state <> 'RETRACTED' and e.original_key is not null
            and e.public_id in (${sql.join(ids.map(id => sql`${id}::uuid`), sql`, `)})
          order by e.public_id
        `);
        return { items: rows };
      });
    },
    claim(id: string) {
      return db.transaction(async tx => {
        const initial = await find(tx, id);
        if (initial.status === 'READY' || initial.status === 'REVOKED' || initial.status === 'FAILED') return { render: false } as const;
        try {
          const { entry: investigation } = await currentPermission(tx, initial);
          const job = await find(tx, id, true);
          if (job.status === 'READY' || job.status === 'REVOKED' || job.status === 'FAILED') return { render: false } as const;
          if (job.expiresAt.getTime() <= Date.now()) throw new ReportError(410, 'EXPORT_EXPIRED');
          const { content, evidence } = await activeProof(tx, job);
          const keys = proofKeys(evidence);
          if (job.status === 'RENDERING' && !stillValid(job.outputEvidenceIds, keys)) throw new ReportError(403, 'EXPORT_EVIDENCE_UNAVAILABLE');
          const fixedEvidence = job.status === 'RENDERING' ? evidence.filter(item => !item.key || job.outputEvidenceIds.includes(item.key)) : evidence;
          await tx.update(caseExports).set({ status: 'RENDERING', outputEvidenceIds: proofKeys(fixedEvidence) }).where(eq(caseExports.id, id));
          return { render: true, format: job.format, object: object(job.id), data: exportDocument(job, content, investigation.title, fixedEvidence) } as const;
        } catch (error) {
          if (!(error instanceof ReportError)) throw error;
          await tx.update(caseExports).set({ status: 'REVOKED' }).where(and(eq(caseExports.id, id), sql`${caseExports.status} <> 'READY'`));
          return { render: false } as const;
        }
      });
    },
    finish(id: string, succeeded: boolean) {
      return db.transaction(async tx => {
        const initial = await find(tx, id);
        try {
          await currentPermission(tx, initial);
          const entry = await find(tx, id, true);
          if (entry.status !== 'RENDERING') return { status: entry.status };
          const proof = await activeProof(tx, entry);
          if (entry.expiresAt.getTime() <= Date.now() || !stillValid(entry.outputEvidenceIds, proofKeys(proof.evidence))) {
            throw new ReportError(403, 'EXPORT_EVIDENCE_UNAVAILABLE');
          }
          const status = succeeded ? 'READY' : 'FAILED';
          await tx.update(caseExports).set({ status }).where(eq(caseExports.id, id));
          return { status };
        } catch (error) {
          if (!(error instanceof ReportError)) throw error;
          await tx.update(caseExports).set({ status: 'REVOKED' }).where(and(eq(caseExports.id, id), sql`${caseExports.status} <> 'READY'`));
          return { status: 'REVOKED' };
        }
      });
    },
    download(id: string, context: Requester) {
      return db.transaction(async tx => {
        const entry = await find(tx, id);
        if (entry.requesterId !== context.actor) throw new ReportError(404, 'EXPORT_NOT_FOUND');
        await currentPermission(tx, entry);
        if (entry.expiresAt.getTime() <= Date.now()) throw new ReportError(410, 'EXPORT_EXPIRED');
        if (entry.status !== 'READY') throw new ReportError(409, 'EXPORT_NOT_READY');
        const proof = await activeProof(tx, entry);
        if (!stillValid(entry.outputEvidenceIds, proofKeys(proof.evidence))) throw new ReportError(403, 'EXPORT_EVIDENCE_UNAVAILABLE');
        await phaseAudit(tx, context.actor, context.requestId, id, 'EXPORT_DOWNLOAD', 'Authorized temporary link',
          { caseId: entry.caseId, version: entry.version, mode: entry.originals ? 'original' : 'redacted', evidenceIds: entry.evidenceIds });
        return { url: await storage.access(object(id)), expiresIn: 60 };
      });
    },
  };
}
