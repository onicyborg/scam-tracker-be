import { timingSafeEqual } from 'node:crypto';
import { Router, json, raw, type ErrorRequestHandler, type Request, type RequestHandler } from 'express';
import { fromNodeHeaders } from 'better-auth/node';
import type { OpenAPIObject } from '@nestjs/swagger';
import type { Pool } from 'pg';
import { z } from 'zod';
import { exportFormats } from '../contracts/phase07-v1';
import type { createAccountAuth } from './auth';
import { caseIdentity } from './cases/routes';
import { identifier, version } from './cases/input';
import type { CaseActor } from './cases/service';
import type { createForum } from './community/service';
import type { createExports } from './exports/service';
import { districtCatalog, type createIncidentMap } from './maps/service';
import { ReportError } from './reports/service';

const reason = z.string().trim().min(4).max(600);
const forumContent = z.object({ title: z.string().trim().max(140).default(''), body: z.string().trim().min(1).max(4000), quoteId: identifier.optional() });
const decisions = z.enum(['APPROVE', 'REJECT', 'HIDE', 'RESTORE', 'DISMISS_FLAGS']);
const district = z.string().regex(/^a\d{3,15}$/).nullable();
const location = z.object({
  eventId: identifier.optional(), expectedVersion: version.optional(),
  district, precision: z.enum(['exact', 'estimated', 'unknown']), source: z.string().trim().min(1).max(240),
  latitude: z.number().min(-12).max(7).nullable().default(null), longitude: z.number().min(94).max(142).nullable().default(null),
}).strict().refine(value => (value.latitude === null) === (value.longitude === null)
  && (value.precision !== 'unknown' || (!value.district && value.latitude === null))
  && (value.precision === 'unknown' || !!value.district || value.latitude !== null));
const groups = z.object({
  incidentId: identifier.optional(), district, reports: z.array(identifier).min(1).max(50).transform(values => [...new Set(values)]), reason,
}).strict();
const exportInput = z.object({
  version, format: z.enum(exportFormats), originals: z.boolean().default(false),
  evidenceIds: z.array(identifier).max(10).default([]).transform(ids => [...new Set(ids)].sort()), requestKey: identifier,
}).strict().refine(value => value.originals === (value.evidenceIds.length > 0));
const queryVersion = z.string().regex(/^\d{1,10}$/).transform(Number).pipe(version);

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ReportError(422, 'INVALID_REQUEST');
  return result.data;
}

const errors: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) { next(error); return; }
  if (error instanceof ReportError) { res.status(error.status).json({ code: error.code, ...error.details }); return; }
  if (error?.status === 400 || error?.status === 413) { res.status(error.status).json({ code: 'INVALID_REQUEST' }); return; }
  if (error?.code === '23505') { res.status(409).json({ code: 'VERSION_CONFLICT' }); return; }
  res.status(503).json({ code: 'SERVICE_UNAVAILABLE' });
};

export function phase07Routes(origin: string, auth: ReturnType<typeof createAccountAuth>['auth'], vault: Pool,
  forum: ReturnType<typeof createForum>, map: ReturnType<typeof createIncidentMap>, exports?: ReturnType<typeof createExports>,
  limit?: (scope: string, id: string, max: number) => Promise<void>) {
  const router = Router();
  const identity = caseIdentity(vault, auth);
  const paths = ['/threads', '/posts', '/map', '/exports', '/admin/forum', '/admin/map', '/cases/:id/locations',
    '/cases/:id/exports', '/cases/:id/export-permissions'];
  router.use(paths, (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
    if (req.method !== 'GET' && req.get('origin') !== origin) throw new ReportError(403, 'FORBIDDEN_ORIGIN');
    next();
  }, json({ limit: '20kb' }));
  const optional = (req: Request) => identity.identify(req.headers);
  async function member(req: Request): Promise<CaseActor> {
    const actor = await optional(req);
    if (!actor) throw new ReportError(401, 'AUTH_REQUIRED');
    if (req.method !== 'GET') await limit?.('phase-07-write', actor.id, 45);
    return actor;
  }
  const staff: RequestHandler = async (req, res, next) => {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers), query: { disableCookieCache: true } });
    if (!session || session.session.recoveryRequired || !session.user.emailVerified) throw new ReportError(403, 'VERIFICATION_REQUIRED');
    if (!session.user.twoFactorEnabled) throw new ReportError(403, 'MFA_REQUIRED');
    const { rows } = await vault.query<{ role: string }>('SELECT role FROM identity_vault.staff_roles WHERE user_id=$1', [session.user.id]);
    if (!['MODERATOR', 'SUPER_ADMIN'].includes(rows[0]?.role)) throw new ReportError(403, 'MODERATOR_REQUIRED');
    res.locals.phaseActor = session.user.id;
    if (req.method !== 'GET') await limit?.('phase-07-staff', session.user.id, 30);
    next();
  };
  const id = (value: unknown) => parse(identifier, value);
  const cursor = (req: Request) => parse(identifier.optional(), req.query.cursor);
  const context = async (req: Request, requestId: string) => ({ actor: (await member(req)).id, requestId });

  router.get('/threads', async (req, res) => {
    const caseId = parse(identifier.optional(), req.query.caseId);
    res.json(await forum.list(caseId ?? null, (await optional(req))?.id, cursor(req)));
  });
  router.post('/threads', async (req, res) => {
    const { caseId, ...input } = parse(forumContent.extend({ caseId: identifier.optional() }).strict(), req.body);
    res.status(201).json(await forum.write(await member(req), input, caseId ?? null));
  });
  router.get('/threads/:id', async (req, res) => res.json(await forum.thread(id(req.params.id), (await optional(req))?.id, cursor(req))));
  router.post('/threads/:id/posts', async (req, res) => {
    res.status(201).json(await forum.write(await member(req), parse(forumContent.omit({ title: true }).extend({ title: z.literal('').default('') }).strict(),
      req.body), null, id(req.params.id)));
  });
  router.post('/threads/:id/photo', async (req,res,next) => { res.locals.photoActor = await member(req); next(); },
    raw({type:['image/jpeg','image/png','image/webp'], limit:'6mb', inflate:false}), async (req,res) => {
      if (!Buffer.isBuffer(req.body)) throw new ReportError(415,'FORUM_PHOTO_INVALID');
      res.status(201).json(await forum.sendPhoto(res.locals.photoActor,id(req.params.id),req.body));
    });
  router.get('/posts/:id/photo', async (req,res) => res.redirect(302,await forum.photo(id(req.params.id),(await optional(req))?.id)));
  router.get('/posts/:id', async (req, res) => res.json(await forum.message(id(req.params.id), (await optional(req))?.id)));
  router.post('/posts/:id/hide', async (req,res) => {
    const actor = await member(req);
    const body = parse(z.object({expectedVersion: version, reason}).strict(), req.body);
    res.json(await forum.hideCaseMessage(actor.id, id(req.params.id), body.expectedVersion, body.reason, res.locals.requestId));
  });
  router.patch('/posts/:id', async (req, res) => {
    const { expectedVersion, ...input } = parse(forumContent.extend({ expectedVersion: version }).strict(), req.body);
    res.json(await forum.edit(await member(req), id(req.params.id), expectedVersion, input));
  });
  router.post('/posts/:id/flags', async (req, res) => {
    res.status(202).json(await forum.report((await member(req)).id, id(req.params.id), parse(z.object({ reason }).strict(), req.body).reason));
  });
  router.get('/admin/forum', staff, async (req, res) => res.json(await forum.queue(res.locals.phaseActor, cursor(req))));
  router.get('/admin/forum/:id', staff, async (req, res) => res.json(await forum.moderationDetail(res.locals.phaseActor, id(req.params.id))));
  router.post('/admin/forum/:id/review', staff, async (req, res) => {
    const input = parse(z.object({ expectedVersion: version, decision: decisions, reason }).strict(), req.body);
    res.json(await forum.review(res.locals.phaseActor, res.locals.requestId, id(req.params.id), input.expectedVersion, input.decision, input.reason));
  });

  router.get('/map/aggregates', async (req, res) => {
    res.json(await map.aggregate(parse(z.enum(['90d', 'all']).default('90d'), req.query.period)));
  });
  router.get('/map/districts', (_req, res) => res.json({ items: districtCatalog }));
  router.get('/admin/map/incidents', staff, async (req, res) => res.json(await map.listIncidents(cursor(req))));
  router.post('/admin/map/incidents', staff, async (req, res) => {
    res.json(await map.decide(res.locals.phaseActor, res.locals.requestId, parse(groups, req.body)));
  });
  router.get('/cases/:id/locations', async (req, res) => res.json(await map.listLocations(id(req.params.id), (await member(req)).id, cursor(req))));
  router.post('/cases/:id/locations', async (req, res) => {
    res.status(201).json(await map.addLocation(id(req.params.id), (await member(req)).id, res.locals.requestId, parse(location, req.body)));
  });

  function exportService() {
    if (!exports) throw new ReportError(503, 'EXPORT_UNAVAILABLE');
    return exports;
  }
  router.get('/cases/:id/exports', async (req, res) => {
    res.json(await exportService().list(id(req.params.id), (await member(req)).id, cursor(req)));
  });
  router.post('/cases/:id/exports', async (req, res) => {
    res.status(202).json(await exportService().create(id(req.params.id), await context(req, res.locals.requestId), parse(exportInput, req.body)));
  });
  router.get('/cases/:id/exports/evidence', async (req, res) => {
    res.json(await exportService().originals(id(req.params.id), (await member(req)).id, parse(queryVersion, req.query.version)));
  });
  router.get('/cases/:id/export-permissions', async (req, res) => {
    res.json(await exportService().permissions(id(req.params.id), (await member(req)).id));
  });
  router.post('/cases/:id/export-permissions', async (req, res) => {
    const { memberId, enabled } = parse(z.object({ memberId: identifier, enabled: z.boolean() }).strict(), req.body);
    res.json(await exportService().grant(id(req.params.id), await context(req, res.locals.requestId), memberId, enabled));
  });
  router.get('/exports/:id', async (req, res) => res.json(await exportService().status(id(req.params.id), (await member(req)).id)));
  router.post('/exports/:id/download', async (req, res) => {
    res.json(await exportService().download(id(req.params.id), await context(req, res.locals.requestId)));
  });
  router.use(paths, errors);
  return router;
}

export function internalExportRoutes(secret: string, service: ReturnType<typeof createExports>) {
  const router = Router();
  const expected = Buffer.from('Bearer ' + secret);
  router.use('/exports', (req, res, next) => {
    const incoming = Buffer.from(req.get('authorization') ?? '');
    if (incoming.length !== expected.length || !timingSafeEqual(incoming, expected)) {
      res.status(403).json({ code: 'FORBIDDEN' }); return;
    }
    next();
  }, json({ limit: '1kb' }));
  router.post('/exports/:id/claim', async (req, res) => res.json(await service.claim(parse(identifier, req.params.id))));
  router.post('/exports/:id/finish', async (req, res) => {
    res.json(await service.finish(parse(identifier, req.params.id), parse(z.object({ succeeded: z.boolean() }).strict(), req.body).succeeded));
  });
  router.use('/exports', errors);
  return router;
}

export function documentPhase07(document: OpenAPIObject) {
  const endpoints = [
    ['get','/threads','List visible or owned threads'], ['post','/threads','Submit a thread'],
    ['get','/threads/{id}','Read an authorized thread and comments'], ['post','/threads/{id}/posts','Submit a comment'],
    ['post','/threads/{id}/photo','Share a case discussion photo'], ['get','/posts/{id}/photo','Open an authorized discussion photo'], ['get','/posts/{id}','Read a case message source'], ['post','/posts/{id}/hide','Hide a message in a moderated case'], ['patch','/posts/{id}','Revise a post'], ['post','/posts/{id}/flags','Report a visible post'],
    ['get','/admin/forum','List forum moderation'], ['get','/admin/forum/{id}','Read a moderation item'],
    ['post','/admin/forum/{id}/review','Record a forum decision'],
    ['get','/map/aggregates','Read public district aggregates'], ['get','/map/districts','List supported districts'],
    ['get','/admin/map/incidents','List moderator-confirmed incident groups'], ['post','/admin/map/incidents','Group reports and assign a public district'],
    ['get','/cases/{id}/locations','Read private case observations'], ['post','/cases/{id}/locations','Add a private observation'],
    ['get','/cases/{id}/exports','List requester exports'], ['post','/cases/{id}/exports','Request a snapshot export'],
    ['get','/cases/{id}/exports/evidence','List usable originals'], ['get','/cases/{id}/export-permissions','Read export permissions'],
    ['post','/cases/{id}/export-permissions','Grant or revoke original export permission'],
    ['get','/exports/{id}','Read export status'], ['post','/exports/{id}/download','Issue a 60-second download link'],
  ] as const;
  for (const [method, route, summary] of endpoints) {
    const path = '/api/v1' + route;
    const status = method === 'post' && (route.endsWith('/exports') || route.endsWith('/flags')) ? 202
      : method === 'post' && ['/threads','/threads/{id}/posts','/cases/{id}/locations'].includes(route) ? 201 : 200;
    document.paths[path] = { ...document.paths[path], [method]: { summary, tags: ['Forum, maps and exports'],
      parameters: [...route.matchAll(/\{([^}]+)\}/g)].map(([, name]) => ({ in: 'path', name, required: true, schema: { type: 'string', format: 'uuid' } })),
      responses: { [status]: { description: summary }, 403: { description: 'Permission required' }, 404: { description: 'Resource unavailable' },
        409: { description: 'Conflict or asynchronous work pending' } },
    } };
  }
}
