import { z } from 'zod';
import { parse } from './errors';

/** Page sizes every list accepts; the frontend offers the same choices. */
export const pageSizes = [10, 20, 50] as const;

const pagingInput = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().refine(n => (pageSizes as readonly number[]).includes(n), 'Pilih 10, 20, atau 50.').default(20),
});

/**
 * Numbered pages for admin and member lists: `?page=2&pageSize=20`.
 * A `cursor` from older clients still works: it starts after that row instead of skipping pages.
 */
export function paging(query: { page?: unknown; pageSize?: unknown; cursor?: unknown }) {
  const { page, pageSize } = parse(pagingInput, { page: query.page || undefined, pageSize: query.pageSize || undefined });
  const cursor = query.cursor ? parse(z.uuid(), query.cursor) : undefined;
  return { page: cursor ? 1 : page, pageSize, cursor, offset: cursor ? 0 : (page - 1) * pageSize };
}

/** Response shape shared by paged lists; `nextCursor` stays for clients that still load more by cursor. */
export function paged<T, R extends { id: string }>(rows: R[], p: { page: number; pageSize: number }, total: number, items: T[]) {
  return { items, total, page: p.page, pageSize: p.pageSize, nextCursor: rows.length > p.pageSize ? rows[p.pageSize - 1].id : null };
}
