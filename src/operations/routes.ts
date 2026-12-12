import { createCaseMerges } from '../cases/merge';
import { Router, json, raw, type ErrorRequestHandler, type Request, type RequestHandler } from 'express';
import { fromNodeHeaders } from 'better-auth/node';
import type { OpenAPIObject } from '@nestjs/swagger';
import { and, desc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { z } from 'zod';
import { reviewDecisions } from '../../contracts/operations-v1';
import { evidenceMaxBytes, evidenceMime } from '../../contracts/reports-v1';
import type { createAccountAuth } from '../auth';
import { checkerPublications } from '../schema';
import { ReportError } from '../reports/service';
import type { ReportStorage } from '../reports/storage';
import { guestCookie, type operationsAccess } from './access';
import { createOperationsAdmin } from './admin';
import { createDisputes } from './disputes';
import { createReviews, type StaffActor } from './reviews';
import { memberNotices, memberPreferences, privacyRequests } from './schema';

const uuid = z.uuid();
const version = z.number().int().min(1).max(2147483646);
const reason = z.string().trim().min(1).max(2000);
const summary = z.string().trim().min(1).max(1000);
const limit = z.number().int().min(1).max(100);
const expiry = z.iso.datetime({ offset: true }).refine(text => Date.parse(text) > Date.now());
const proofIds = z.array(uuid).min(1).max(10);
const officialFields = z.object({
  officialReference: z.url({ protocol: /^https$/ }).max(300).optional(),
  officialScope: z.enum(['PAYMENT_IDENTIFIER', 'REPORTED_INCIDENT']).optional(),
});
const checklist = z.object({
  targetEvidence: proofIds, fraudEvidence: proofIds, redactions: z.array(uuid).max(10),
  redactionChecked: z.literal(true), sourceGroup: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,100}$/), sourceRationale: reason,
  ...officialFields.shape,
}).strict()
  .refine(value => !value.officialReference || Boolean(value.officialScope), {
    path: ['officialScope'], when: payload => officialFields.safeParse(payload.value).success,
  })
  .refine(value => !value.officialScope || Boolean(value.officialReference), {
    path: ['officialReference'], when: payload => officialFields.safeParse(payload.value).success,
  });
const reviewInput = z.object({
  decision: z.enum(reviewDecisions), expectedVersion: version, reason, checklist: checklist.optional(),
}).strict();
const reviewErrors: Record<string, string> = {
  reason: 'Isi alasan keputusan atau keterangan untuk reporter.',
  'checklist.targetEvidence': 'Pilih minimal satu bukti yang mengaitkan tujuan pembayaran dengan kejadian.',
  'checklist.fraudEvidence': 'Pilih minimal satu bukti yang mendukung dugaan penipuan.',
  'checklist.redactions': 'Pilih salinan redaksi yang sesuai untuk bukti gambar.',
  'checklist.redactionChecked': 'Centang konfirmasi setelah memeriksa redaksi dan ringkasan publik.',
  'checklist.sourceGroup': 'Isi kode kelompok sumber. Gunakan huruf, angka, tanda hubung, atau garis bawah.',
  'checklist.sourceRationale': 'Jelaskan asal informasi dan alasan pengelompokan sumber.',
  'checklist.officialReference': 'Isi tautan HTTPS untuk konfirmasi resmi, atau kosongkan cakupannya.',
  'checklist.officialScope': 'Pilih cakupan untuk tautan konfirmasi resmi yang diisi.',
};

function parseReview(payload: unknown) {
  const result = reviewInput.safeParse(payload);
  if (result.success && (result.data.decision !== 'APPROVE' || result.data.checklist)) return result.data;
  const fieldErrors: Record<string, string> = {};
  if (!result.success) {
    for (const issue of result.error.issues) {
      const field = issue.path.filter(part => typeof part !== 'number').join('.');
      if (reviewErrors[field]) fieldErrors[field] = reviewErrors[field];
    }
  } else {
    for (const field of ['targetEvidence', 'fraudEvidence', 'redactionChecked', 'sourceGroup', 'sourceRationale']) {
      fieldErrors['checklist.' + field] = reviewErrors['checklist.' + field];
    }
  }
  throw new ReportError(422, 'INVALID_REQUEST', Object.keys(fieldErrors).length ? { fieldErrors } : undefined);
}
const tier = z.object({ days: z.number().int().min(1).max(3650), approvals: z.number().int().min(1).max(500), limit }).strict();
const quota = z.object({ base: limit, established: tier, trusted: tier, backlog: z.object({ limit, until: expiry }).strict().nullable() })
  .strict().refine(value => value.base < value.established.limit && value.established.limit < value.trusted.limit
    && value.established.days < value.trusted.days && value.established.approvals < value.trusted.approvals);

export function documentOperations(document: OpenAPIObject) {
  const paths = [
    ['post', '/admin/case-merges', 'Case merge case-merges', 201],
    ['get', '/cases/{id}/merges', 'Case merge merges', 200],
    ['post', '/cases/{id}/merges/{mergeId}', 'Case merge {mergeId}', 200],
    ['get', '/cases/{id}/origins', 'Case merge origins', 200],
    ['get', '/cases/{id}/origins/{kind}/{asset}', 'Case merge {asset}', 302],
    ['get', '/admin/reports', 'List the moderation queue', 200],
    ['get', '/admin/reports/{id}', 'Read a reviewable report', 200],
    ['post', '/admin/reports/{id}/review', 'Record a review decision', 200],
    ['post', '/admin/evidence/{id}/original', 'Authorize and audit access to a clean private original', 200],
    ['get', '/publications/{id}/evidence', 'List approved public redactions', 200],
    ['get', '/publications/{id}/evidence/{evidence}', 'Open an eligible redacted copy', 302],
    ['get', '/admin/disputes', 'List disputes for review', 200],
    ['get', '/admin/disputes/{id}', 'Read a dispute for review', 200],
    ['post', '/admin/disputes/{id}/decision', 'Record a dispute decision', 200],
    ['post', '/dispute-access/challenges', 'Request a limited email session', 202],
    ['post', '/dispute-access/exchange', 'Redeem a one-time dispute challenge', 200],
    ['get', '/disputes', 'List disputes for the current claimant', 200],
    ['post', '/disputes', 'Create a private dispute', 201],
    ['get', '/disputes/{id}', 'Read the dispute as a party', 200],
    ['post', '/disputes/{id}/responses', 'Record a party response', 200],
    ['post', '/disputes/{id}/evidence', 'Create a dispute evidence upload intent', 201],
    ['put', '/disputes/{id}/evidence/{evidenceId}', 'Upload and queue dispute evidence scan', 200],
    ['get', '/disputes/{id}/shared-copy', 'Open the approved copy for the current party', 200],
    ['get', '/notifications', 'List private member notifications', 200],
    ['patch', '/notifications/{id}', 'Mark a member notification as read', 200],
    ['get', '/me/preferences', 'Read member notification preferences', 200],
    ['patch', '/me/preferences', 'Save member notification preferences', 200],
    ['get', '/privacy/requests', 'List privacy requests for the current member', 200],
    ['post', '/privacy/requests', 'Create a privacy request', 201],
    ['get', '/privacy/requests/{id}', 'Read a private request and decision', 200],
    ['get', '/admin/privacy/requests', 'List privacy requests for review', 200],
    ['post', '/admin/privacy/requests/{id}/decision', 'Record a privacy decision', 200],
    ['get', '/admin/operations/metrics', 'Read backlog and scan counts', 200],
    ['get', '/admin/operations/audit', 'Read operations audit', 200],
    ['get', '/admin/operations/quota', 'Read the current quota policy', 200],
    ['patch', '/admin/operations/quota', 'Update the quota policy', 200],
    ['patch', '/admin/operations/contributors/{id}', 'Set a contribution limit or suspension', 200],
    ['get', '/admin/operations/contributors', 'List account aliases for administrative actions', 200],
    ['patch', '/admin/operations/holds/{id}', 'Apply or release a report hold', 200],
    ['post', '/admin/operations/retention/{id}', 'Evaluate a versioned submitted-report retention policy', 200],
  ] as const;
  for (const [method, route, summary, status] of paths) {
    const path = '/api/v1' + route;
    document.paths[path] = { ...document.paths[path], [method]: { tags: ['Moderation and operations'], summary,
      parameters: [...route.matchAll(/\{([^}]+)\}/g)].map(([, name]) => ({ name, in: 'path', required: true, schema: name === 'kind' ? { type: 'string', enum: ['photo','evidence'] } : { type: 'string', format: 'uuid' } })),
      responses: { [status]: { description: summary } },
    } };
  }
}

function parse<T>(schema: z.ZodType<T>, payload: unknown) {
  const result = schema.safeParse(payload);
  if (!result.success) throw new ReportError(422, 'INVALID_REQUEST');
  return result.data;
}

export function operationsRoutes(origin: string, pool: Pool, vault: Pool,
  auth: ReturnType<typeof createAccountAuth>['auth'], access: ReturnType<typeof operationsAccess>, storage: ReportStorage) {
  const router = Router();
  const db = drizzle(pool);
  const reviews = createReviews(pool);
  const disputes = createDisputes(pool, storage);
  const admin = createOperationsAdmin(pool);
  const merges = createCaseMerges(pool);
  const paths = ['/admin/case-merges', '/cases/:id/merges', '/cases/:id/origins', '/admin/reports', '/admin/disputes', '/admin/privacy', '/admin/operations', '/disputes', '/dispute-access',
    '/notifications', '/me/preferences', '/privacy/requests', '/publications'];

  router.use(paths, (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
    if (req.method !== 'GET' && req.get('origin') !== origin) throw new ReportError(403, 'FORBIDDEN_ORIGIN');
    next();
  }, json({ limit: '16kb' }));

  async function member(req: Request, verified = false) {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!session) throw new ReportError(401, 'AUTH_REQUIRED');
    if (session.session.recoveryRequired || (verified && !session.user.emailVerified)) throw new ReportError(403, 'VERIFICATION_REQUIRED');
    return session;
  }
  const staff: RequestHandler = async (req, res, next) => {
    const session = await member(req, true);
    if (!session.user.twoFactorEnabled) throw new ReportError(403, 'MFA_REQUIRED');
    const result = await vault.query<{role: string}>('SELECT role FROM identity_vault.staff_roles WHERE user_id=$1', [session.user.id]);
    const role = result.rows[0]?.role;
    if (role !== 'MODERATOR' && role !== 'SUPER_ADMIN') throw new ReportError(403, 'MODERATOR_REQUIRED');
    res.locals.staff = { id: session.user.id, role, requestId: res.locals.requestId } satisfies StaffActor;
    if (req.method !== 'GET') await access.reserve('staff', session.user.id, 30);
    next();
  };
  const supervisor: RequestHandler = (_req, res, next) => {
    if (res.locals.staff.role !== 'SUPER_ADMIN') throw new ReportError(403, 'ADMIN_REQUIRED');
    next();
  };
  const cursor = (req: Request) => parse(uuid.optional(), req.query.cursor);
  async function party(req: Request) {
    const guest = await access.guest(req);
    return guest ?? { id: (await member(req, true)).user.id };
  }

  router.post('/admin/case-merges', staff, async (req, res) => {
    const { first, second, reason } = parse(z.object({ first: uuid, second: uuid, reason: z.string().trim().min(1).max(1000) }).strict(), req.body);
    res.status(201).json(await merges.propose(res.locals.staff.id, first, second, reason, res.locals.requestId));
  });
  router.get('/cases/:id/merges', async (req, res) => {
    res.json(await merges.list((await member(req)).user.id, parse(uuid, req.params.id)));
  });
  router.post('/cases/:id/merges/:mergeId', async (req, res) => {
    const { approve } = parse(z.object({ approve: z.boolean() }).strict(), req.body);
    res.json(await merges.decide((await member(req,true)).user.id, parse(uuid, req.params.id), parse(uuid, req.params.mergeId), approve, res.locals.requestId));
  });
  router.get('/cases/:id/origins', async (req, res) => {
    res.json(await merges.origins((await member(req)).user.id, parse(uuid, req.params.id)));
  });
  router.get('/cases/:id/origins/:kind/:asset', async (req, res) => {
    const kind = parse(z.enum(['photo','evidence']), req.params.kind);
    const key = await merges.asset((await member(req)).user.id, parse(uuid, req.params.id), parse(uuid, req.params.asset), kind);
    res.redirect(302, await storage.access(key, kind === 'photo' ? 'inline' : 'attachment'));
  });

  router.get('/admin/reports', staff, async (req, res) => {
    const state = parse(z.enum(['PENDING_REVIEW', 'NEEDS_EVIDENCE', 'APPROVED', 'REJECTED']).default('PENDING_REVIEW'), req.query.state);
    res.json(await reviews.queue(res.locals.staff, state, cursor(req)));
  });
  router.get('/publications/:id/evidence', async (req, res) => {
    await access.reserve('public-redactions', req.ip ?? 'unknown', 30);
    res.json((await reviews.publicRedactions(parse(uuid, req.params.id))).map(({ id }) => ({ id })));
  });
  router.get('/publications/:id/evidence/:evidence', async (req, res) => {
    await access.reserve('public-redactions', req.ip ?? 'unknown', 30);
    const match = parse(uuid, req.params.evidence);
    const item = (await reviews.publicRedactions(parse(uuid, req.params.id))).find(({ id }) => id === match);
    if (!item?.key) throw new ReportError(404, 'EVIDENCE_NOT_FOUND');
    res.redirect(302, await storage.access(item.key, 'inline'));
  });
  router.get('/admin/reports/:id', staff, async (req, res) => { res.json(await reviews.detail(res.locals.staff, parse(uuid, req.params.id))); });
  router.post('/admin/reports/:id/review', staff, async (req, res) => {
    const body = parseReview(req.body);
    res.json(await reviews.decide(res.locals.staff, parse(uuid, req.params.id), body));
  });
  router.get('/admin/operations/metrics', staff, async (_req, res) => { res.json(await admin.metrics()); });
  router.get('/admin/operations/audit', staff, supervisor, async (req, res) => { res.json(await admin.history(cursor(req))); });
  router.get('/admin/operations/quota', staff, supervisor, async (_req, res) => { res.json(await admin.quota()); });
  router.patch('/admin/operations/quota', staff, supervisor, async (req, res) => {
    const body = parse(z.object({ expectedVersion: z.number().int().min(0).max(2147483646), policy: quota, reason }).strict(), req.body);
    res.json(await admin.editQuota(res.locals.staff, body.expectedVersion, body.policy, body.reason));
  });
  router.get('/admin/operations/contributors', staff, supervisor, async (req, res) => {
    const after = cursor(req);
    const result = await vault.query<{id: string; alias: string}>(`select public_id as id,name as alias from identity_vault.users
      where id<>$1 and ($2::uuid is null or public_id>$2) order by public_id limit 31`, [res.locals.staff.id, after ?? null]);
    res.json({ items: result.rows.slice(0, 30), nextCursor: result.rows.length > 30 ? result.rows[29].id : null });
  });
  router.patch('/admin/operations/contributors/:id', staff, supervisor, async (req, res) => {
    const id = parse(uuid, req.params.id);
    const body = parse(z.object({ suspendedUntil: expiry.nullable(), overrideUntil: expiry.nullable(), overrideLimit: limit.nullable(), reason }).strict()
      .refine(value => Boolean(value.overrideLimit) === Boolean(value.overrideUntil)), req.body);
    const target = await vault.query<{id: string}>('select id from identity_vault.users where public_id=$1 and id<>$2', [id, res.locals.staff.id]);
    if (!target.rows[0]) throw new ReportError(404, 'ACCOUNT_NOT_FOUND');
    res.json(await admin.contribution(res.locals.staff, target.rows[0].id, { suspendedUntil: body.suspendedUntil ? new Date(body.suspendedUntil) : null,
      overrideUntil: body.overrideUntil ? new Date(body.overrideUntil) : null, overrideLimit: body.overrideLimit }, body.reason));
  });
  router.patch('/admin/operations/holds/:id', staff, supervisor, async (req, res) => {
    const body = parse(z.object({ enabled: z.boolean(), reason }).strict(), req.body);
    res.json(await admin.hold(res.locals.staff, parse(uuid, req.params.id), body.enabled, body.reason));
  });
  router.post('/admin/operations/retention/:id', staff, supervisor, async (req, res) => {
    const days = z.number().int().min(1).max(3650);
    const policy = parse(z.object({ version: z.string().trim().min(1).max(40), rejectedDays: days, retractedDays: days }).strict(), req.body);
    res.json(await admin.retention(parse(uuid, req.params.id), policy));
  });
  router.get('/admin/privacy/requests', staff, supervisor, async (req, res) => {
    res.json(await admin.privacy(parse(z.enum(['OPEN', 'RESOLVED']).default('OPEN'), req.query.state), cursor(req)));
  });
  router.post('/admin/privacy/requests/:id/decision', staff, supervisor, async (req, res) => {
    const body = parse(z.object({ expectedVersion: version, response: summary, reason }).strict(), req.body);
    res.json(await admin.privacyDecision(res.locals.staff, parse(uuid, req.params.id), body.expectedVersion, body.response, body.reason));
  });
  router.post('/dispute-access/challenges', async (req, res) => {
    const body = parse(z.object({ email: z.email().max(254), publication: uuid, turnstile: z.string().max(2048).optional() }).strict(), req.body);
    await access.reserve('dispute-peer', req.ip ?? 'unknown', 5);
    await access.reserve('dispute-email', body.email.trim().toLowerCase(), 2);
    await access.verifyTurnstile('dispute_access', body.turnstile);
    const [publication] = await db.select({ id: checkerPublications.id }).from(checkerPublications)
      .where(eq(checkerPublications.publicId, body.publication));
    if (publication) await access.challenge(body.email, body.publication);
    res.status(202).json({ accepted: true });
  });
  router.post('/dispute-access/exchange', async (req, res) => {
    await access.reserve('dispute-exchange', req.ip ?? 'unknown', 15);
    const { token } = parse(z.object({ token: z.string().regex(/^[a-zA-Z0-9_-]{43}$/) }).strict(), req.body);
    const session = await access.exchange(token);
    res.cookie(guestCookie, session.token, { httpOnly: true, secure: origin.startsWith('https:'), sameSite: 'strict', maxAge: 3600000, path: '/api/v1' });
    res.json({ publication: session.publication });
  });
  router.get('/disputes', async (req, res) => { res.json(await disputes.list(await party(req))); });
  router.post('/disputes', async (req, res) => {
    const actor = await party(req);
    await access.reserve('dispute-create', actor.id, 5);
    const input = parse(z.object({ publication: uuid, relationship: z.enum(['OWNER', 'REPRESENTATIVE', 'OTHER']), reason }).strict(), req.body);
    res.status(201).json(await disputes.create(actor, input.publication, input.relationship, input.reason));
  });
  router.get('/disputes/:id', async (req, res) => { res.json(await disputes.read(await party(req), parse(uuid, req.params.id))); });
  router.post('/disputes/:id/evidence', async (req, res) => {
    const actor = await party(req);
    await access.reserve('dispute-evidence', actor.id, 12);
    const body = parse(z.object({ mime: z.enum(evidenceMime), size: z.number().int().min(1).max(evidenceMaxBytes) }).strict(), req.body);
    res.status(201).json(await disputes.intent(actor, parse(uuid, req.params.id), body.mime, body.size));
  });
  router.put('/disputes/:id/evidence/:evidenceId', raw({ type: [...evidenceMime], limit: evidenceMaxBytes, inflate: false }), async (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw new ReportError(415, 'EVIDENCE_TYPE_INVALID');
    res.json(await disputes.upload(await party(req), parse(uuid, req.params.id), parse(uuid, req.params.evidenceId), req.get('content-type') ?? '', req.body, res.locals.requestId));
  });
  router.get('/disputes/:id/shared-copy', async (req, res) => {
    res.json(await disputes.copy(await party(req), parse(uuid, req.params.id)));
  });
  router.post('/disputes/:id/responses', async (req, res) => {
    const actor = await party(req);
    await access.reserve('dispute-response', actor.id, 10);
    const body = parse(z.object({ expectedVersion: version, content: reason }).strict(), req.body);
    res.json(await disputes.respond(actor, parse(uuid, req.params.id), body.expectedVersion, body.content));
  });
  router.get('/admin/disputes', staff, async (req, res) => {
    const state = parse(z.enum(['OPEN', 'AWAITING_REPORTER', 'AWAITING_CLAIMANT', 'RESOLVED']).default('OPEN'), req.query.state);
    res.json(await disputes.queue(res.locals.staff, state, cursor(req)));
  });
  router.get('/admin/disputes/:id', staff, async (req, res) => { res.json(await disputes.detail(res.locals.staff, parse(uuid, req.params.id))); });
  router.post('/admin/disputes/:id/decision', staff, async (req, res) => {
    const body = parse(z.object({ decision: z.enum(['REQUEST_REPORTER', 'REQUEST_CLAIMANT', 'RESTRICT', 'RESTORE', 'DISMISS', 'UPHOLD_OWNERSHIP']),
      expectedVersion: version, reason, claimantSummary: summary, reporterSummary: summary,
      ownershipEvidence: uuid.optional(), sharedCopy: uuid.nullable().optional() }).strict(), req.body);
    res.json(await disputes.decide(res.locals.staff, parse(uuid, req.params.id), body));
  });
  router.get('/notifications', async (req, res) => {
    const { user } = await member(req);
    res.json(await db.select({ id: memberNotices.id, kind: memberNotices.kind, resource: memberNotices.resource,
      readAt: memberNotices.readAt, createdAt: memberNotices.createdAt, deadline: memberNotices.deadline })
      .from(memberNotices).where(and(eq(memberNotices.ownerId, user.id), sql`(${memberNotices.kind}<>'DRAFT_EXPIRING' or exists
        (select 1 from public.reports r where r.public_id=${memberNotices.resource} and r.state='DRAFT' and r.expires_at=${memberNotices.deadline}))`))
      .orderBy(desc(memberNotices.id)).limit(50));
  });
  router.patch('/notifications/:id', async (req, res) => {
    const { user } = await member(req);
    const [updated] = await db.update(memberNotices).set({ readAt: new Date() }).where(and(eq(memberNotices.ownerId, user.id),
      eq(memberNotices.id, parse(uuid, req.params.id)))).returning({ id: memberNotices.id });
    if (!updated) throw new ReportError(404, 'NOTICE_NOT_FOUND');
    res.json(updated);
  });
  router.get('/me/preferences', async (req, res) => {
    const { user } = await member(req);
    const [settings] = await db.select({ email: memberPreferences.email }).from(memberPreferences).where(eq(memberPreferences.ownerId, user.id));
    res.json(settings ?? { email: false });
  });
  router.patch('/me/preferences', async (req, res) => {
    const { user } = await member(req);
    const settings = parse(z.object({ email: z.boolean() }).strict(), req.body);
    await db.insert(memberPreferences).values({ ownerId: user.id, ...settings })
      .onConflictDoUpdate({ target: memberPreferences.ownerId, set: settings });
    res.json(settings);
  });
  router.get('/privacy/requests', async (req, res) => {
    const { user } = await member(req, true);
    res.json(await db.select({ id: privacyRequests.publicId, state: privacyRequests.state, kind: privacyRequests.kind,
      response: privacyRequests.response }).from(privacyRequests).where(eq(privacyRequests.ownerId, user.id)).orderBy(desc(privacyRequests.id)).limit(30));
  });
  router.get('/privacy/requests/:id', async (req, res) => {
    const { user } = await member(req, true);
    const [row] = await db.select({ id: privacyRequests.publicId, state: privacyRequests.state, kind: privacyRequests.kind,
      response: privacyRequests.response }).from(privacyRequests).where(and(eq(privacyRequests.ownerId, user.id), eq(privacyRequests.publicId, parse(uuid, req.params.id))));
    if (!row) throw new ReportError(404, 'REQUEST_NOT_FOUND');
    res.json(row);
  });
  router.post('/privacy/requests', async (req, res) => {
    const { user } = await member(req, true);
    await access.reserve('privacy-request', user.id, 5);
    const body = parse(z.object({ kind: z.enum(['ACCESS', 'CORRECTION', 'DELETION']), explanation: reason }).strict(), req.body);
    const [row] = await db.insert(privacyRequests).values({ ownerId: user.id, ...body }).returning({ id: privacyRequests.publicId, state: privacyRequests.state });
    res.status(201).json(row);
  });
  const failure: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error instanceof ReportError ? error.status : error.type === 'entity.too.large' ? 413 : error.type === 'entity.parse.failed' ? 400 : 503;
    res.status(status).json({ code: error instanceof ReportError ? error.code : 'OPERATIONS_UNAVAILABLE', requestId: res.locals.requestId,
      ...(error instanceof ReportError ? error.details : undefined) });
  };
  router.use(paths, failure);
  return router;
}
