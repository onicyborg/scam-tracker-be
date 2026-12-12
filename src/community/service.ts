import sharp from 'sharp';
import { v7 } from 'uuid';
import type { ReportStorage } from '../reports/storage';
import { and, desc, eq, exists, isNull, lt, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import type { CaseActor } from '../cases/service';
import { publishedCases, publicText } from '../cases/publication';
import { caseMembers } from '../cases/schema';
import { caseAccess, phaseAudit, type AppTx } from '../phase07-access';
import { ReportError } from '../reports/service';
import { inspectPost } from './policy';
import { forumFlags, forumPosts, forumRevisions } from './schema';

type Post = typeof forumPosts.$inferSelect;
type Revision = typeof forumRevisions.$inferSelect;
type Contents = { title: string; body: string; quoteId?: string };
type Decision = 'APPROVE' | 'REJECT' | 'HIDE' | 'RESTORE' | 'DISMISS_FLAGS';

const sameScope = (caseId: string | null) => caseId ? eq(forumPosts.caseId, caseId) : isNull(forumPosts.caseId);
const visible = (actorId?: string) => or(actorId ? eq(forumPosts.authorId, actorId) : undefined,
  and(sql`${forumPosts.publicVersion} is not null`, isNull(forumPosts.hiddenAt)));

async function getPost(tx: AppTx, id: string, lock = false) {
  const query = tx.select().from(forumPosts).where(eq(forumPosts.id, id));
  const [post] = lock ? await query.for('update') : await query;
  if (!post) throw new ReportError(404, 'FORUM_NOT_FOUND');
  return post;
}

async function scope(tx: AppTx, caseId: string | null, actorId?: string, write = false) {
  if (!caseId) return;
  if (!actorId) throw new ReportError(404, 'FORUM_NOT_FOUND');
  await caseAccess(tx, caseId, actorId, write);
}

async function revision(tx: AppTx, postId: string, version: number) {
  const [result] = await tx.select().from(forumRevisions)
    .where(and(eq(forumRevisions.postId, postId), eq(forumRevisions.version, version)));
  if (!result) throw new ReportError(404, 'FORUM_NOT_FOUND');
  return result;
}

function maySee(post: Post, actorId?: string) {
  return post.authorId === actorId || !!post.publicVersion && !post.hiddenAt;
}

async function validateQuote(tx: AppTx, caseId: string | null, id: string, self?: string) {
  if (id === self) throw new ReportError(422, 'FORUM_INVALID_QUOTE');
  const quoted = await getPost(tx, id);
  if (quoted.caseId !== caseId || quoted.hiddenAt || !quoted.publicVersion) throw new ReportError(422, 'FORUM_INVALID_QUOTE');
  if (quoted.threadId) {
    const parent = await getPost(tx, quoted.threadId);
    if (parent.hiddenAt || !parent.publicVersion) throw new ReportError(422, 'FORUM_INVALID_QUOTE');
  }
  return revision(tx, quoted.id, quoted.publicVersion);
}

async function writeRevision(tx: AppTx, post: Post, content: Contents, version: number, enforceReview: boolean) {
  const checked = inspectPost(content.title, content.body);
  if (!post.threadId && !checked.title) throw new ReportError(422, 'FORUM_TITLE_REQUIRED');
  const quote = content.quoteId ? await validateQuote(tx, post.caseId, content.quoteId, post.id) : undefined;
  const isCaseConversation = post.caseId !== null && post.threadId === post.caseId;
  const pending = enforceReview || (!isCaseConversation && (checked.pending || !!quote && inspectPost(quote.title, quote.body).pending));
  const state = pending ? 'PENDING' : 'VISIBLE';
  await tx.insert(forumRevisions).values({ postId: post.id, version, title: checked.title, body: checked.body, quoteId: content.quoteId, state });
  await tx.update(forumPosts).set({ version, publicVersion: pending ? post.publicVersion : version }).where(eq(forumPosts.id, post.id));
  return { id: post.id, threadId: post.threadId, version, state };
}

function view(post: Post, selection: Revision, actorId?: string) {
  return { id: post.id, photo: !!post.photoKey, threadId: post.threadId, version: selection.version, title: selection.title, body: selection.body,
    alias: post.alias, createdAt: post.createdAt, state: selection.state, mine: post.authorId === actorId,
    publishedVersion: post.authorId === actorId ? post.publicVersion : undefined,
    hidden: post.authorId === actorId ? !!post.hiddenAt : undefined };
}

async function viewPost(tx: AppTx, post: Post, actorId?: string, includeQuote = true) {
  const selected = await revision(tx, post.id, post.authorId === actorId ? post.version : post.publicVersion!);
  let quote;
  if (includeQuote && selected.quoteId) {
    try {
      const source = await validateQuote(tx, post.caseId, selected.quoteId, post.id);
      quote = { id: source.postId, body: source.body.slice(0, 280) };
    } catch (error) {
      if (!(error instanceof ReportError)) throw error;
    }
  }
  return { ...view(post, selected, actorId), quote };
}

export function createForum(pool: Pool, storage?: ReportStorage) {
  const db = drizzle(pool);
  return {
    list(caseId: string | null, actorId?: string, cursor?: string) {
      return db.transaction(async tx => {
        await scope(tx, caseId, actorId);
        const rows = await tx.select().from(forumPosts).where(and(sameScope(caseId), isNull(forumPosts.threadId),
          visible(actorId), cursor ? lt(forumPosts.id, cursor) : undefined)).orderBy(desc(forumPosts.id)).limit(21);
        const items = await Promise.all(rows.slice(0, 20).map(post => viewPost(tx, post, actorId, false)));
        return { items, nextCursor: rows.length > 20 ? items.at(-1)?.id : null };
      });
    },
    async sendPhoto(actor: CaseActor, caseId: string, bytes: Buffer) {
      if (!storage) throw new ReportError(503, 'FORUM_STORAGE_UNAVAILABLE');
      await db.transaction(tx => caseAccess(tx, caseId, actor.id, false));
      let jpeg: Buffer;
      try {
        const image = sharp(bytes, { limitInputPixels: 24000000, failOn: 'warning' });
        const info = await image.metadata();
        if (!['jpeg','png','webp'].includes(info.format) || (info.pages ?? 1) > 1) throw new Error('format');
        jpeg = await image.rotate().resize({ width: 1800, height: 1800, fit: 'inside', withoutEnlargement: true }).jpeg({quality: 84}).toBuffer();
      } catch { throw new ReportError(422, 'FORUM_PHOTO_INVALID'); }
      return db.transaction(async tx => {
        await caseAccess(tx, caseId, actor.id, true);
        const thread = await getPost(tx, caseId, true);
        if (thread.caseId !== caseId || thread.hiddenAt || !thread.publicVersion) throw new ReportError(404, 'FORUM_NOT_FOUND');
        const id = v7();
        const photoKey = storage.prefix + 'case-chat/' + caseId + '/' + id + '.jpg';
        const [post] = await tx.insert(forumPosts).values({id, caseId, threadId:caseId, authorId:actor.id, alias:actor.alias, photoKey}).returning();
        const result = await writeRevision(tx, post, {title:'',body:'Foto diskusi'}, 1, false);
        await storage.upload(photoKey, 'image/jpeg', jpeg);
        return result;
      });
    },
    async photo(id: string, actorId?: string) {
      if (!storage) throw new ReportError(503, 'FORUM_STORAGE_UNAVAILABLE');
      return db.transaction(async tx => {
        const post = await getPost(tx,id);
        if (!post.caseId || post.threadId !== post.caseId || !post.photoKey || post.hiddenAt || !post.publicVersion)
          throw new ReportError(404, 'FORUM_NOT_FOUND');
        const thread = await getPost(tx, post.caseId);
        if (thread.hiddenAt || !thread.publicVersion) throw new ReportError(404, 'FORUM_NOT_FOUND');
        if (!(await publishedCases(tx,post.caseId)).length) await scope(tx,post.caseId,actorId);
        return storage.access(post.photoKey,'inline');
      });
    },
    async hideCaseMessage(actorId: string, id: string, expected: number, reason: string, requestId: string) {
      return db.transaction(async tx => {
        const initial = await getPost(tx, id);
        if (!initial.caseId || initial.threadId !== initial.caseId) throw new ReportError(404, 'FORUM_NOT_FOUND');
        const { member } = await caseAccess(tx, initial.caseId, actorId, true);
        if (member.role !== 'owner' && member.role !== 'moderator') throw new ReportError(403, 'CASE_READ_ONLY');
        const post = await getPost(tx, id, true);
        if (post.version !== expected) throw new ReportError(409, 'VERSION_CONFLICT');
        if (!post.hiddenAt) {
          await tx.update(forumPosts).set({hiddenAt: new Date()}).where(eq(forumPosts.id, id));
          await phaseAudit(tx, actorId, requestId, id, 'CASE_MESSAGE_HIDDEN', reason, {version: expected});
        }
        return { hidden: true };
      });
    },
    async message(id: string, actorId?: string) {
      return db.transaction(async tx => {
        const post = await getPost(tx, id);
        await scope(tx, post.caseId, actorId);
        if (!post.caseId || post.threadId !== post.caseId || post.hiddenAt || !post.publicVersion) throw new ReportError(404, 'FORUM_NOT_FOUND');
        return viewPost(tx, post, actorId);
      });
    },
    thread(id: string, actorId?: string, cursor?: string) {
      return db.transaction(async tx => {
        const post = await getPost(tx, id);
        const publicRoom = post.caseId === id && (await publishedCases(tx, id)).length > 0;
        if (!publicRoom) await scope(tx, post.caseId, actorId);
        if (post.threadId || !maySee(post, actorId)) throw new ReportError(404, 'FORUM_NOT_FOUND');
        const rows = await tx.select().from(forumPosts).where(and(eq(forumPosts.threadId, id), visible(actorId),
          cursor ? lt(forumPosts.id, cursor) : undefined)).orderBy(desc(forumPosts.id)).limit(31);
        const items = await Promise.all(rows.slice(0, 30).map(row => viewPost(tx, row, actorId)));
        const visibleItems = publicRoom ? items.map(item => ({ ...item, body: publicText(item.body),
          quote: item.quote && { ...item.quote, body: publicText(item.quote.body) } })) : items;
        return { post: await viewPost(tx, post, actorId), items: visibleItems, nextCursor: rows.length > 30 ? items.at(-1)?.id : null };
      });
    },
    write(actor: CaseActor, content: Contents, caseId: string | null, threadId?: string) {
      return db.transaction(async tx => {
        if (threadId) {
          const thread = await getPost(tx, threadId);
          if (thread.threadId || !maySee(thread, actor.id) || thread.hiddenAt) throw new ReportError(404, 'FORUM_NOT_FOUND');
          caseId = thread.caseId;
        }
        await scope(tx, caseId, actor.id);
        if (threadId) {
          const thread = await getPost(tx, threadId, true);
          if (thread.hiddenAt || !thread.publicVersion) throw new ReportError(409, 'FORUM_THREAD_PENDING');
        }
        const [entry] = await tx.insert(forumPosts).values({ caseId, threadId, authorId: actor.id, alias: actor.alias }).returning();
        return writeRevision(tx, entry, content, 1, false);
      });
    },
    edit(actor: CaseActor, id: string, expected: number, content: Contents) {
      return db.transaction(async tx => {
        const original = await getPost(tx, id);
        await scope(tx, original.caseId, actor.id);
        const post = await getPost(tx, id, true);
        if (post.authorId !== actor.id) throw new ReportError(404, 'FORUM_NOT_FOUND');
        if (post.version !== expected) throw new ReportError(409, 'VERSION_CONFLICT', { currentVersion: post.version });
        const existing = await revision(tx, id, post.version);
        return writeRevision(tx, post, { ...content, quoteId: content.quoteId ?? existing.quoteId ?? undefined },
          post.version + 1, !!post.hiddenAt);
      });
    },
    report(actorId: string, id: string, reason: string) {
      return db.transaction(async tx => {
        const post = await getPost(tx, id);
        await scope(tx, post.caseId, actorId);
        if (post.authorId === actorId || !maySee(post)) throw new ReportError(404, 'FORUM_NOT_FOUND');
        if (post.threadId && !maySee(await getPost(tx, post.threadId))) throw new ReportError(404, 'FORUM_NOT_FOUND');
        await tx.insert(forumFlags).values({ postId: id, reporterId: actorId, reason }).onConflictDoNothing();
        return { received: true };
      });
    },
    async queue(staffId: string, cursor?: string) {
      const pending = db.select({ id: forumRevisions.postId }).from(forumRevisions)
        .where(and(eq(forumRevisions.postId, forumPosts.id), eq(forumRevisions.version, forumPosts.version), eq(forumRevisions.state, 'PENDING')));
      const flagged = db.select({ id: forumFlags.postId }).from(forumFlags).where(and(eq(forumFlags.postId, forumPosts.id), isNull(forumFlags.resolvedAt)));
      const allowed = db.select({ id: caseMembers.caseId }).from(caseMembers)
        .where(and(eq(caseMembers.caseId, forumPosts.caseId), eq(caseMembers.userId, staffId), eq(caseMembers.accepted, true)));
      const records = await db.select({
        post: forumPosts, revision: forumRevisions,
        flags: sql<number>`(select count(*)::int from forum_flags f where f.post_id = ${forumPosts.id} and f.resolved_at is null)`,
      }).from(forumPosts).innerJoin(forumRevisions, and(eq(forumPosts.id, forumRevisions.postId), eq(forumPosts.version, forumRevisions.version)))
        .where(and(or(isNull(forumPosts.caseId), exists(allowed)), or(exists(pending), exists(flagged)),
          cursor ? lt(forumPosts.id, cursor) : undefined)).orderBy(desc(forumPosts.id)).limit(31);
      const items = records.slice(0, 30).map(({ post, revision, flags }) => ({
        ...view(post, revision, post.authorId), mine: post.authorId === staffId, flags,
      }));
      return { items, nextCursor: records.length > 30 ? items.at(-1)?.id : null };
    },
    review(staffId: string, requestId: string, id: string, expected: number, decision: Decision, reason: string) {
      return db.transaction(async tx => {
        const original = await getPost(tx, id);
        await scope(tx, original.caseId, staffId);
        const post = await getPost(tx, id, true);
        if (post.authorId === staffId) throw new ReportError(403, 'FORUM_OWN_REVIEW');
        if (post.version !== expected) throw new ReportError(409, 'VERSION_CONFLICT', { currentVersion: post.version });
        const current = await revision(tx, id, post.version);
        if (decision === 'APPROVE' || decision === 'REJECT') {
          if (current.state !== 'PENDING') throw new ReportError(409, 'FORUM_ALREADY_REVIEWED');
          if (decision === 'APPROVE' && current.quoteId) await validateQuote(tx, post.caseId, current.quoteId, post.id);
          const state = decision === 'APPROVE' ? 'VISIBLE' : 'REJECTED';
          await tx.update(forumRevisions).set({ state, reason }).where(and(eq(forumRevisions.postId, id), eq(forumRevisions.version, expected)));
          if (decision === 'APPROVE') await tx.update(forumPosts).set({ publicVersion: expected }).where(eq(forumPosts.id, id));
        }
        if (decision === 'HIDE' || decision === 'RESTORE') {
          if (!post.publicVersion) throw new ReportError(409, 'FORUM_NO_PUBLIC_VERSION');
          await tx.update(forumPosts).set({ hiddenAt: decision === 'HIDE' ? new Date() : null }).where(eq(forumPosts.id, id));
        }
        if (decision === 'HIDE' || decision === 'DISMISS_FLAGS') {
          await tx.update(forumFlags).set({ resolvedAt: new Date() }).where(and(eq(forumFlags.postId, id), isNull(forumFlags.resolvedAt)));
        }
        await phaseAudit(tx, staffId, requestId, id, 'FORUM_' + decision, reason, { version: expected });
        return { reviewed: true };
      });
    },
    moderationDetail(staffId: string, id: string) {
      return db.transaction(async tx => {
        const post = await getPost(tx, id);
        await scope(tx, post.caseId, staffId);
        const latest = await revision(tx, id, post.version);
        const flags = await tx.select({ reason: forumFlags.reason, createdAt: forumFlags.createdAt }).from(forumFlags)
          .where(and(eq(forumFlags.postId, id), isNull(forumFlags.resolvedAt))).orderBy(desc(forumFlags.createdAt)).limit(30);
        return { ...view(post, latest, post.authorId), flags, mine: post.authorId === staffId };
      });
    },
  };
}
