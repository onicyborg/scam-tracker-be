import { and, desc, eq, inArray, isNull, lt } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { v7 } from 'uuid';
import type { z } from 'zod';
import type { CaseContent, CaseNode, CaseRole, Source } from '../../contracts/cases-v1';
import { publishedCases, publicText } from './publication';
import { forumPosts } from '../community/schema';
import { operationsAudit } from '../operations/schema';
import { reportEvidence, reports } from '../reports/schema';
import { ReportError } from '../reports/service';
import { prepareAttachment } from './attachment';
import type { ReportStorage } from '../reports/storage';
import type { attachmentNodeInput, addEventInput, canvasInput, createCaseInput, editEventInput } from './input';
import { canvasSnapshots, caseDocuments, caseJoinRequests, caseMembers, caseMerges, investigationCases } from './schema';

export type CaseActor = { id: string; profileId: string; alias: string; verified: boolean };
type Member = typeof caseMembers.$inferSelect;
type Case = typeof investigationCases.$inferSelect;
type Database = ReturnType<typeof drizzle>;
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

const viewMember = (member: Member) => ({ id: member.publicUserId, alias: member.alias, role: member.role, accepted: member.accepted });

function find<T extends { id: string }>(items: T[], id: string) {
  const item = items.find(item => item.id === id);
  if (!item) throw new ReportError(422, 'CASE_ITEM_NOT_FOUND');
  return item;
}

function checkEndpoints(content: CaseContent, from: string, to: string) {
  if (from === to) throw new ReportError(422, 'CASE_EDGE_INVALID');
  find(content.nodes, from);
  find(content.nodes, to);
}

async function ownedResources(db: Transaction, owner: string, caseId: string, sources: Source[]) {
  const reportIds = sources.flatMap(source => source.kind === 'report' ? [source.id] : []);
  const evidenceIds = sources.flatMap(source => source.kind === 'evidence' ? [source.id] : []);
  const ownedReports = reportIds.length ? await db.select({ id: reports.publicId }).from(reports)
    .where(and(eq(reports.ownerId, owner), inArray(reports.publicId, reportIds))) : [];
  const ownedEvidence = evidenceIds.length ? await db.select({ id: reportEvidence.publicId }).from(reportEvidence)
    .innerJoin(reports, eq(reportEvidence.reportId, reports.id))
    .where(and(eq(reports.ownerId, owner), inArray(reportEvidence.publicId, evidenceIds),
      isNull(reportEvidence.disputeId), eq(reportEvidence.state, 'CLEAN'))) : [];
  const messageIds = sources.flatMap(source => source.kind === 'message' ? [source.id] : []);
  const messages = messageIds.length ? await db.select({ id: forumPosts.id }).from(forumPosts)
    .where(and(eq(forumPosts.threadId, caseId), eq(forumPosts.caseId, caseId), isNull(forumPosts.hiddenAt),
      inArray(forumPosts.id, messageIds))) : [];
  const messageSet = new Set(messages.map(row => row.id));
  const reportSet = new Set(ownedReports.map(row => row.id));
  const evidenceSet = new Set(ownedEvidence.map(row => row.id));
  return (source: Source) => source.kind === 'note' || (source.kind === 'report' ? reportSet : source.kind === 'message' ? messageSet : evidenceSet).has(source.id);
}

export function createCases(pool: Pool, storage?: ReportStorage) {
  const db = drizzle(pool);

  async function access(tx: Transaction, caseId: string, actorId: string, mode: 'read' | 'edit' | 'owner' | 'accept') {
    // The case row orders snapshot commits, membership changes and socket delivery.
    const [current] = await tx.select().from(investigationCases).where(eq(investigationCases.id, caseId))
      .for(mode === 'read' ? 'share' : 'update');
    if (!current) throw new ReportError(404, 'CASE_NOT_FOUND');
    const [member] = await tx.select().from(caseMembers).where(and(eq(caseMembers.caseId, caseId), eq(caseMembers.userId, actorId)));
    if (!member || (!member.accepted && mode !== 'accept')) throw new ReportError(404, 'CASE_NOT_FOUND');
    if ((mode === 'edit' && member.role === 'viewer') || (mode === 'owner' && member.role !== 'owner')) {
      throw new ReportError(403, 'CASE_READ_ONLY');
    }
    return { current, member };
  }

  async function snapshot(tx: Transaction, caseId: string, version: number) {
    const [row] = await tx.select().from(canvasSnapshots).where(and(eq(canvasSnapshots.caseId, caseId), eq(canvasSnapshots.version, version)));
    if (!row) throw new ReportError(404, 'CASE_VERSION_NOT_FOUND');
    return row;
  }

  async function rootIds(tx: Transaction, caseId: string, initial?: Awaited<ReturnType<typeof snapshot>>): Promise<string[]> {
    const first = initial ?? await snapshot(tx, caseId, 1);
    if (first.action === 'merged') {
      const [merge] = await tx.select({ first: caseMerges.first, second: caseMerges.second })
        .from(caseMerges).where(eq(caseMerges.mergedId, caseId));
      if (!merge) return [];
      const firstRoots = await rootIds(tx, merge.first);
      const secondRoots = await rootIds(tx, merge.second);
      return [...firstRoots, ...secondRoots];
    }
    return first.content.nodes.filter(node => node.sources.some(source => source.kind === 'report')).map(node => node.id);
  }

  function requireMutableNode(roots: ReadonlySet<string>, id: string) {
    if (roots.has(id)) throw new ReportError(403, 'CASE_ROOT_NODE_LOCKED');
  }

  async function requireSources(tx: Transaction, actorId: string, caseId: string, sources: Source[]) {
    if (sources.length === 0) return;
    if (sources.length > 8) throw new ReportError(422, 'CASE_SOURCE_LIMIT');
    const mayRead = await ownedResources(tx, actorId, caseId, sources);
    if (!sources.every(mayRead)) throw new ReportError(404, 'CASE_SOURCE_NOT_FOUND');
  }

  async function change(actorId: string, caseId: string, expected: number, action: string,
    apply: (tx: Transaction, content: CaseContent) => Promise<void>) {
    return db.transaction(async tx => {
      const { current } = await access(tx, caseId, actorId, 'edit');
      if (current.version !== expected) throw new ReportError(409, 'VERSION_CONFLICT', { currentVersion: current.version });
      const { content } = await snapshot(tx, caseId, current.version);
      await apply(tx, content);
      if (content.nodes.length > 150 || content.edges.length > 300 || content.events.length > 200) {
        throw new ReportError(422, 'CASE_CONTENT_LIMIT');
      }
      const version = current.version + 1;
      await tx.insert(canvasSnapshots).values({ caseId, version, content, actorId, action });
      await tx.update(investigationCases).set({ version, updatedAt: new Date() }).where(eq(investigationCases.id, caseId));
      return { version };
    });
  }

  async function audit(tx: Transaction, actorId: string, action: string, current: Case, requestId: string, details: Record<string, unknown>) {
    await tx.insert(operationsAudit).values({ actorId, action, subject: current.id, requestId, reason: 'Case membership', details });
  }

  async function currentDocument(tx: Transaction, caseId: string) {
    const [document] = await tx.select({version: caseDocuments.version, canvasVersion: caseDocuments.canvasVersion,
      createdAt: caseDocuments.createdAt, content: caseDocuments.content}).from(caseDocuments)
      .where(eq(caseDocuments.caseId, caseId)).orderBy(desc(caseDocuments.version)).limit(1);
    return document ?? null;
  }

  return {
    async document(actorId: string, caseId: string) {
      return db.transaction(async tx => {
        await access(tx, caseId, actorId, 'read');
        return { document: await currentDocument(tx, caseId) };
      });
    },
    async publishDocument(actorId: string, caseId: string, input: {version: number; canvasVersion: number; summary: string; items: string[]}) {
      return db.transaction(async tx => {
        const { current, member } = await access(tx, caseId, actorId, 'edit');
        if (member.role !== 'owner' && member.role !== 'moderator') throw new ReportError(403, 'CASE_READ_ONLY');
        const prior = await currentDocument(tx, caseId);
        if (current.version !== input.canvasVersion || input.version !== (prior?.version ?? 0)) throw new ReportError(409, 'VERSION_CONFLICT');
        const {content} = await snapshot(tx, caseId, current.version);
        const ids = new Set(input.items);
        const findings = [...content.nodes, ...content.edges].filter(n => ids.has(n.id)).map(n => ({
          id: n.id, label: 'label' in n ? (n.kind === 'PERSON' ? 'Pihak yang disebut' : publicText(n.label)) : publicText(n.rationale),
          status: n.status, sources: n.sources.map(s => s.kind === 'report' ? 'Laporan awal' : s.kind === 'evidence' ? 'Bukti privat' : s.kind === 'message' ? 'Pesan diskusi' : 'Catatan kontributor')
        }));
        const chronology = content.events.filter(e => ids.has(e.id)).map(e => ({id:e.id, title:publicText(e.title), date:e.date}));
        if (ids.size !== findings.length + chronology.length) throw new ReportError(422, 'CASE_ITEM_NOT_FOUND');
        await tx.insert(caseDocuments).values({caseId, version: input.version + 1, canvasVersion: current.version,
          authorId: actorId, content: {summary: publicText(input.summary), findings, chronology}});
        return { document: await currentDocument(tx, caseId) };
      });
    },
    async publicList(before?: string) {
      return db.transaction(async tx => {
        const rows = await publishedCases(tx, undefined, before);
        return { items: rows.slice(0, 30), nextCursor: rows.length > 30 ? rows[29].id : null };
      });
    },
    async publicRoom(caseId: string, actorId?: string) {
      return db.transaction(async tx => {
        const [published] = await publishedCases(tx, caseId);
        if (!published) throw new ReportError(404, 'CASE_NOT_FOUND');
        const [current] = await tx.select().from(investigationCases).where(eq(investigationCases.id, caseId));
        const { content } = await snapshot(tx, caseId, current.version);
        // The root links to the private submission. Its public text comes from the reviewed publication.
        const nodes = content.nodes.map(n => ({ id: n.id, kind: n.kind, position: n.position, status: n.status,
          label: n.sources.some(s => s.kind === 'report') ? 'Laporan awal' : n.kind === 'PERSON' ? 'Pihak yang disebut' : publicText(n.label) }));
        const edges = content.edges.map(e => ({ id: e.id, kind: e.kind, from: e.from, to: e.to,
          fromSide: e.fromSide, toSide: e.toSide, status: e.status }));
        const [request] = actorId ? await tx.select({ status: caseJoinRequests.status }).from(caseJoinRequests)
          .where(and(eq(caseJoinRequests.caseId, caseId), eq(caseJoinRequests.userId, actorId))) : [];
        return { ...published, document: await currentDocument(tx, caseId), nodes, edges, signedIn: !!actorId, requestStatus: request?.status ?? null };
      });
    },
    async list(actor: CaseActor, before?: string) {
      const rows = await db.select({ id: investigationCases.id, title: investigationCases.title, version: investigationCases.version,
        updatedAt: investigationCases.updatedAt, role: caseMembers.role, accepted: caseMembers.accepted })
        .from(caseMembers).innerJoin(investigationCases, eq(caseMembers.caseId, investigationCases.id))
        .where(and(eq(caseMembers.userId, actor.id), before ? lt(investigationCases.id, before) : undefined))
        .orderBy(desc(investigationCases.id)).limit(31);
      const items = rows.slice(0, 30);
      return { items, nextCursor: rows.length > 30 ? items.at(-1)?.id : null };
    },
    async create(actor: CaseActor, input: z.infer<typeof createCaseInput>) {
      if (!actor.verified) throw new ReportError(403, 'L2_REQUIRED');
      return db.transaction(async tx => {
        const [current] = await tx.insert(investigationCases).values({ ...input, ownerId: actor.id }).returning();
        await tx.insert(caseMembers).values({ caseId: current.id, userId: actor.id, publicUserId: actor.profileId,
          alias: actor.alias, role: 'owner', accepted: true });
        await tx.insert(canvasSnapshots).values({ caseId: current.id, version: current.version, actorId: actor.id,
          action: 'created', content: { nodes: [], edges: [], events: [] } });
        return { id: current.id, version: current.version };
      });
    },
    async detail(actorId: string, caseId: string) {
      return db.transaction(async tx => {
        const { current, member } = await access(tx, caseId, actorId, 'read');
        const members = await tx.select().from(caseMembers).where(eq(caseMembers.caseId, caseId)).orderBy(caseMembers.alias);
        const [report] = await tx.select({ id: reports.publicId }).from(reports).where(eq(reports.caseId, caseId)).limit(1);
        const published = report && (await publishedCases(tx, caseId)).length > 0;
        const requests = member.role === 'owner' || member.role === 'moderator' ? await tx.select({
          id: caseJoinRequests.publicUserId, alias: caseJoinRequests.alias }).from(caseJoinRequests)
          .where(and(eq(caseJoinRequests.caseId, caseId), eq(caseJoinRequests.status, 'pending'))) : [];
        return { published: !!published, requests, threadId: report || (await tx.select({ id: forumPosts.id }).from(forumPosts).where(and(eq(forumPosts.id, caseId), eq(forumPosts.caseId, caseId))).limit(1)).length ? current.id : null, id: current.id, title: current.title, description: current.description, version: current.version,
          role: member.role, members: members.filter(row => member.role === 'owner' || row.accepted)
            .map(row => ({ ...viewMember(row), isCreator: row.userId === current.ownerId })) };
      });
    },
    async invite(actorId: string, caseId: string, role: CaseRole, candidate: () => Promise<CaseActor | undefined>, requestId: string) {
      return db.transaction(async tx => {
        const { current, member } = await access(tx, caseId, actorId, 'edit');
        if (member.role !== 'owner' && (member.role !== 'moderator' || role !== 'editor' || !(await publishedCases(tx, caseId)).length))
          throw new ReportError(403, 'CASE_READ_ONLY');
        const target = await candidate();
        if (!target) throw new ReportError(404, 'CASE_INVITEE_NOT_FOUND');
        if (target.id === current.ownerId || target.id === actorId) throw new ReportError(422, 'CASE_MEMBER_PROTECTED');
        const members = await tx.select().from(caseMembers).where(eq(caseMembers.caseId, caseId));
        const previous = members.find(row => row.userId === target.id);
        if (member.role === 'moderator' && previous) throw new ReportError(403, 'CASE_READ_ONLY');
        if (role === 'moderator' && !previous?.accepted) throw new ReportError(422, 'CASE_ACTIVE_MEMBER_REQUIRED');
        if (previous?.role === 'owner' || role === 'owner') throw new ReportError(403, 'CASE_MEMBER_PROTECTED');
        if (!previous && members.length >= 50) throw new ReportError(422, 'CASE_MEMBER_LIMIT');
        const next = { caseId, userId: target.id, publicUserId: target.profileId, alias: target.alias, role, accepted: previous?.accepted ?? false };
        await tx.insert(caseMembers).values(next).onConflictDoUpdate({ target: [caseMembers.caseId, caseMembers.userId], set: { role } });
        await audit(tx, actorId, previous ? 'CASE_ROLE_CHANGED' : 'CASE_INVITED', current, requestId,
          { member: target.profileId, role, previousRole: previous?.role });
        return viewMember(next);
      });
    },
    async requestJoin(actor: CaseActor, caseId: string) {
      return db.transaction(async tx => {
        const [current] = await tx.select().from(investigationCases).where(eq(investigationCases.id, caseId)).for('update');
        if (!current || !(await publishedCases(tx, caseId)).length) throw new ReportError(404, 'CASE_NOT_FOUND');
        const [member] = await tx.select().from(caseMembers).where(and(eq(caseMembers.caseId, caseId), eq(caseMembers.userId, actor.id)));
        if (member) throw new ReportError(409, 'CASE_ALREADY_INVITED');
        await tx.insert(caseJoinRequests).values({ caseId, userId: actor.id, publicUserId: actor.profileId, alias: actor.alias }).onConflictDoNothing();
        const [request] = await tx.select().from(caseJoinRequests).where(and(eq(caseJoinRequests.caseId, caseId), eq(caseJoinRequests.userId, actor.id)));
        return { status: request.status };
      });
    },
    async decideJoin(actorId: string, caseId: string, profileId: string, approve: boolean, requestId: string) {
      return db.transaction(async tx => {
        const { current, member } = await access(tx, caseId, actorId, 'edit');
        if (member.role !== 'owner' && member.role !== 'moderator') throw new ReportError(403, 'CASE_READ_ONLY');
        const where = and(eq(caseJoinRequests.caseId, caseId), eq(caseJoinRequests.publicUserId, profileId));
        const [request] = await tx.select().from(caseJoinRequests).where(where);
        if (!request || request.status !== 'pending') throw new ReportError(409, 'CASE_REQUEST_CLOSED');
        if (approve) {
          const members = await tx.select().from(caseMembers).where(eq(caseMembers.caseId, caseId));
          if (members.length >= 50 && !members.some(m => m.userId === request.userId)) throw new ReportError(422, 'CASE_MEMBER_LIMIT');
          await tx.insert(caseMembers).values({caseId, userId: request.userId, alias: request.alias, publicUserId: profileId, role: 'editor', accepted: true})
            .onConflictDoUpdate({target: [caseMembers.caseId, caseMembers.userId], set: { accepted: true }});
        }
        const status = approve ? 'approved' : 'rejected';
        await tx.update(caseJoinRequests).set({status}).where(where);
        await audit(tx, actorId, 'CASE_JOIN_DECIDED', current, requestId, { member: profileId, status });
        return { status };
      });
    },
    async accept(actorId: string, caseId: string, requestId: string) {
      return db.transaction(async tx => {
        const { current, member } = await access(tx, caseId, actorId, 'accept');
        if (!member.accepted) {
          await tx.update(caseMembers).set({ accepted: true }).where(and(eq(caseMembers.caseId, caseId), eq(caseMembers.userId, actorId)));
          await audit(tx, actorId, 'CASE_INVITATION_ACCEPTED', current, requestId, { role: member.role });
        }
        return { id: caseId, role: member.role };
      });
    },
    async revoke(actorId: string, caseId: string, publicUserId: string, requestId: string) {
      return db.transaction(async tx => {
        const { current } = await access(tx, caseId, actorId, 'owner');
        const [target] = await tx.select().from(caseMembers).where(and(eq(caseMembers.caseId, caseId), eq(caseMembers.publicUserId, publicUserId)));
        if (!target) throw new ReportError(404, 'CASE_INVITEE_NOT_FOUND');
        if (target.userId === current.ownerId || target.role === 'owner') {
          throw new ReportError(403, 'CASE_MEMBER_PROTECTED');
        }
        await tx.delete(caseMembers).where(and(eq(caseMembers.caseId, caseId), eq(caseMembers.userId, target.userId)));
        await audit(tx, actorId, 'CASE_REVOKED', current, requestId, { member: publicUserId, role: target.role });
        return target.userId;
      });
    },
    async read(actorId: string, caseId: string, requested?: number) {
      return db.transaction(async tx => {
        const { current } = await access(tx, caseId, actorId, 'read');
        const row = await snapshot(tx, caseId, requested ?? current.version);
        const { content, version } = row;
        const roots = new Set(await rootIds(tx, caseId, version === 1 ? row : undefined));
        const mayRead = await ownedResources(tx, actorId, caseId, [...content.nodes, ...content.edges, ...content.events].flatMap(item => item.sources));
        const project = <T extends { sources: Source[] }>(item: T) => {
          const sources = item.sources.filter(mayRead);
          return { ...item, sources, restrictedSources: item.sources.length - sources.length };
        };
        return { version, currentVersion: current.version, nodes: content.nodes.map(node => ({ ...project(node), isRoot: roots.has(node.id) })), edges: content.edges.map(project),
          events: content.events.map(project).sort((a, b) => (a.date ?? '9999').localeCompare(b.date ?? '9999') || a.id.localeCompare(b.id)) };
      });
    },
    async history(actorId: string, caseId: string, before?: number) {
      return db.transaction(async tx => {
        await access(tx, caseId, actorId, 'read');
        const rows = await tx.select({ version: canvasSnapshots.version, action: canvasSnapshots.action, createdAt: canvasSnapshots.createdAt,
          alias: caseMembers.alias }).from(canvasSnapshots)
          .leftJoin(caseMembers, and(eq(caseMembers.caseId, canvasSnapshots.caseId), eq(caseMembers.userId, canvasSnapshots.actorId), eq(caseMembers.accepted, true)))
          .where(and(eq(canvasSnapshots.caseId, caseId), before ? lt(canvasSnapshots.version, before) : undefined))
          .orderBy(desc(canvasSnapshots.version)).limit(21);
        return { items: rows.slice(0, 20), nextCursor: rows.length > 20 ? rows[19].version : null };
      });
    },
    async saveAttachmentNode(actorId: string, caseId: string, input: z.infer<typeof attachmentNodeInput>, mime: string, bytes: Buffer) {
      if (!storage) throw new ReportError(503, 'CASE_ATTACHMENT_UNAVAILABLE');
      await db.transaction(tx => access(tx, caseId, actorId, 'edit'));
      const prepared = await prepareAttachment(input.kind, mime, bytes);
      const attachment = { id: v7(), name: input.name, mime: prepared.mime, size: bytes.length };
      return change(actorId, caseId, input.expectedVersion, 'canvas', async (tx, content) => {
        if (input.id) requireMutableNode(new Set(await rootIds(tx, caseId)), input.id);
        const prior = input.id ? find(content.nodes, input.id) : undefined;
        if (!prior && content.nodes.length >= 150) throw new ReportError(422, 'CASE_CONTENT_LIMIT');
        const node: CaseNode = {
          id: prior?.id ?? v7(), kind: input.kind, label: input.label, position: prior?.position ?? input.position,
          detail: 'detail' in prepared ? prepared.detail : undefined, attachment, sources: prior?.sources ?? [], status: 'proposal',
        };
        await storage.upload(storage.prefix + 'case-node/' + attachment.id, prepared.mime, prepared.bytes);
        if (prior) Object.assign(prior, node);
        else content.nodes.push(node);
      });
    },
    attachmentUrl(actorId: string, caseId: string, attachmentId: string, requested?: number) {
      if (!storage) throw new ReportError(503, 'CASE_ATTACHMENT_UNAVAILABLE');
      return db.transaction(async tx => {
        const { current } = await access(tx, caseId, actorId, 'read');
        const { content } = await snapshot(tx, caseId, requested ?? current.version);
        const attachment = content.nodes.find(node => node.attachment?.id === attachmentId)?.attachment;
        if (!attachment) throw new ReportError(404, 'CASE_ATTACHMENT_NOT_FOUND');
        return storage.access(storage.prefix + 'case-node/' + attachment.id, attachment.mime.startsWith('image/') ? 'inline' : 'attachment');
      });
    },
    editCanvas(actorId: string, caseId: string, input: z.infer<typeof canvasInput>) {
      return change(actorId, caseId, input.expectedVersion, 'canvas', async (tx, content) => {
        const hasNodeChanges = input.operations.some(op => op.type === 'editNode' || op.type === 'deleteNode'
          || (op.type === 'addSource' && op.target === 'node'));
        const roots = new Set(hasNodeChanges ? await rootIds(tx, caseId) : []);
        for (const op of input.operations) {
          switch (op.type) {
            case 'review': {
              const { member } = await access(tx, caseId, actorId, 'edit');
              if (member.role !== 'owner' && member.role !== 'moderator') throw new ReportError(403, 'CASE_READ_ONLY');
              const item = op.target === 'node' ? find(content.nodes, op.id) : find(content.edges, op.id);
              item.status = op.status;
              break;
            }
            case 'addNode':
              await requireSources(tx, actorId, caseId, op.value.sources);
              content.nodes.push({ ...op.value, id: v7(), status: 'proposal' });
              break;
            case 'editNode': {
              requireMutableNode(roots, op.id);
              if (op.value.sources) await requireSources(tx, actorId, caseId, op.value.sources);
              const node = find(content.nodes, op.id);
              if (node.kind !== op.value.kind) {
                delete node.detail;
                delete node.attachment;
              }
              Object.assign(node, op.value, { status: 'proposal' });
              break;
            }
            case 'moveNode':
              find(content.nodes, op.id).position = op.position;
              break;
            case 'deleteNode':
              requireMutableNode(roots, op.id);
              find(content.nodes, op.id);
              content.nodes = content.nodes.filter(node => node.id !== op.id);
              content.edges = content.edges.filter(edge => edge.from !== op.id && edge.to !== op.id);
              break;
            case 'addEdge':
              checkEndpoints(content, op.value.from, op.value.to);
              await requireSources(tx, actorId, caseId, op.value.sources);
              content.edges.push({ ...op.value, id: v7(), status: 'proposal' });
              break;
            case 'editEdge':
              checkEndpoints(content, op.value.from, op.value.to);
              if (op.value.sources) await requireSources(tx, actorId, caseId, op.value.sources);
              Object.assign(find(content.edges, op.id), op.value, { status: 'proposal' });
              break;
            case 'deleteEdge':
              find(content.edges, op.id);
              content.edges = content.edges.filter(edge => edge.id !== op.id);
              break;
            case 'addSource': {
              if (op.target === 'node') requireMutableNode(roots, op.id);
              const item = op.target === 'node' ? find(content.nodes, op.id) : find(content.edges, op.id);
              if (item.sources.length >= 8) throw new ReportError(422, 'CASE_SOURCE_LIMIT');
              await requireSources(tx, actorId, caseId, [op.source]);
              item.sources.push(op.source);
              item.status = 'proposal';
              break;
            }
          }
        }
      });
    },
    addEvent(actorId: string, caseId: string, input: z.infer<typeof addEventInput>) {
      return change(actorId, caseId, input.expectedVersion, 'event_added', async (tx, content) => {
        await requireSources(tx, actorId, caseId, input.event.sources);
        content.events.push({ ...input.event, id: v7() });
      });
    },
    editEvent(actorId: string, caseId: string, id: string, input: z.infer<typeof editEventInput>) {
      return change(actorId, caseId, input.expectedVersion, 'event_updated', async (tx, content) => {
        if (input.event.sources) await requireSources(tx, actorId, caseId, input.event.sources);
        Object.assign(find(content.events, id), input.event);
      });
    },
    deleteEvent(actorId: string, caseId: string, id: string, expectedVersion: number) {
      return change(actorId, caseId, expectedVersion, 'event_removed', async (_tx, content) => {
        find(content.events, id);
        content.events = content.events.filter(event => event.id !== id);
      });
    },
    async withMembership<T>(actorId: string, caseId: string, use: (version: number) => T | Promise<T>) {
      return db.transaction(async tx => {
        const { current } = await access(tx, caseId, actorId, 'read');
        return use(current.version);
      });
    },
  };
}
