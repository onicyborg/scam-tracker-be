import { z } from 'zod';
import { losses, relations, type ReportFields } from '../../contracts/reports-v1';
import { parseQris } from '../../contracts/qris-v1';
import { normalizeAccount } from '../checker/providers';
import { identifierDigest } from '../checker/service';

const names = <T extends string>(values: Record<T, unknown>) => Object.keys(values) as [T, ...T[]];
const target = z.discriminatedUnion('type', [
  z.object({ type: z.literal('BANK'), provider: z.string().max(32), value: z.string().max(32) }).strict(),
  z.object({ type: z.literal('WALLET'), provider: z.string().max(32), value: z.string().max(32) }).strict(),
  z.object({ type: z.literal('QRIS'), value: z.string().max(1024) }).strict(),
]);
export const draftInput = z.object({
  category: z.string().trim().max(30).optional(),
  relationship: z.enum(names(relations)).optional(),
  chronology: z.string().trim().max(8000).optional(),
  occurredOn: z.iso.date().optional(),
  loss: z.enum(names(losses)).optional(),
  amountMinor: z.string().regex(/^[0-9]{1,15}$/).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  target: target.nullable().optional(),
}).strict();

export function normalizeTarget(key: Buffer, input: z.infer<typeof target>) {
  const qr = input.type === 'QRIS' ? parseQris(input.value) : undefined;
  const namespace = input.type === 'QRIS' ? 'nmid' : input.provider;
  const value = input.type === 'QRIS' ? qr?.status === 'VALID' ? qr.nmid : undefined : normalizeAccount(input.type, namespace, input.value);
  if (!value) return;
  const field: NonNullable<ReportFields['target']> = { type: input.type, namespace, masked: '••••' + value.slice(-4) };
  return { field, digest: identifierDigest(key, input.type, namespace, value) };
}
