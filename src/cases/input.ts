import { z } from 'zod';
import { caseRoles, nodeKinds, nodeSides, relationKinds } from '../../contracts/cases-v1';

export const identifier = z.uuid();
export const title = z.string().trim().min(1).max(120);
export const version = z.number().int().min(1).max(2147483646);
const description = z.string().trim().max(2000);
const position = z.object({ x: z.number().min(-100000).max(100000), y: z.number().min(-100000).max(100000) }).strict();
const source = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('note'), text: z.string().trim().min(1).max(240) }).strict(),
  z.object({ kind: z.literal('message'), id: identifier }).strict(),
  z.object({ kind: z.literal('report'), id: identifier }).strict(),
  z.object({ kind: z.literal('evidence'), id: identifier }).strict(),
]);
const sources = z.array(source).max(8);
const detail = z.union([
  z.object({ text: z.string().trim().min(1).max(500) }).strict(),
  z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) }).strict(),
]).nullable().optional();
const nodeFields = z.object({ kind: z.enum(nodeKinds), label: title, position, sources, detail }).strict();
function validNodeDetail({ kind, detail }: Pick<z.infer<typeof nodeFields>, 'kind' | 'detail'>) {
  if (!detail) return true;
  if (kind === 'LOCATION') return 'latitude' in detail;
  if (!('text' in detail)) return false;
  if (kind === 'SOCIAL' || kind === 'WEBSITE') return z.url({ protocol: /^https?$/ }).safeParse(detail.text).success;
  if (kind === 'PHONE' || kind === 'WALLET') return /^\+?[0-9][0-9 ()-]{5,24}$/.test(detail.text);
  if (kind === 'BANK') return /^[0-9]{4,32}$/.test(detail.text);
  return true;
}
const node = nodeFields.refine(validNodeDetail, { path: ['detail'] });
const edge = z.object({
  from: identifier, to: identifier, fromSide: z.enum(nodeSides).optional(), toSide: z.enum(nodeSides).optional(),
  kind: z.enum(relationKinds), rationale: z.string().trim().min(1).max(400), sources,
}).strict();
const event = z.object({
  title, description, date: z.iso.date().nullable(), precision: z.enum(['exact', 'estimated', 'unknown']), sources: sources.min(1),
}).strict().refine(value => value.precision === 'unknown' ? value.date === null : value.date !== null);
const nodeUpdate = nodeFields.partial({ sources: true }).refine(validNodeDetail, { path: ['detail'] });
const edgeUpdate = edge.partial({ sources: true });
const eventUpdate = z.object({
  title, description, date: z.iso.date().nullable(), precision: z.enum(['exact', 'estimated', 'unknown']), sources: sources.min(1).optional(),
}).strict().refine(value => value.precision === 'unknown' ? value.date === null : value.date !== null);

export const createCaseInput = z.object({ title, description }).strict();
export const inviteInput = z.object({ alias: z.string().trim().min(1).max(40), role: z.enum(caseRoles) }).strict();
export const canvasInput = z.object({
  expectedVersion: version,
  operations: z.array(z.discriminatedUnion('type', [
    z.object({ type: z.literal('addNode'), value: node }).strict(),
    z.object({ type: z.literal('editNode'), id: identifier, value: nodeUpdate }).strict(),
    z.object({ type: z.literal('moveNode'), id: identifier, position }).strict(),
    z.object({ type: z.literal('deleteNode'), id: identifier }).strict(),
    z.object({ type: z.literal('addEdge'), value: edge.extend({ sources: sources.default([]) }) }).strict(),
    z.object({ type: z.literal('editEdge'), id: identifier, value: edgeUpdate }).strict(),
    z.object({ type: z.literal('deleteEdge'), id: identifier }).strict(),
    z.object({ type: z.literal('review'), target: z.enum(['node', 'edge']), id: identifier, status: z.enum(['approved', 'clarification']) }).strict(),
    z.object({ type: z.literal('addSource'), target: z.enum(['node', 'edge']), id: identifier, source }).strict(),
  ])).min(1).max(30),
}).strict();
export const addEventInput = z.object({ expectedVersion: version, event }).strict();
export const editEventInput = z.object({ expectedVersion: version, event: eventUpdate }).strict();
export const deleteEventInput = z.object({ expectedVersion: version }).strict();

export const attachmentNodeInput = z.object({
  expectedVersion: version, id: identifier.optional(), kind: z.enum(['QRIS', 'EVIDENCE']),
  label: title, position, name: z.string().trim().min(1).max(255),
}).strict();
