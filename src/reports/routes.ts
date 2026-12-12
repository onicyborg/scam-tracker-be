import { Router, json, raw, type ErrorRequestHandler, type RequestHandler } from 'express';
import { fromNodeHeaders } from 'better-auth/node';
import { z } from 'zod';
import type { OpenAPIObject } from '@nestjs/swagger';
import { agreement, categories, evidenceMaxBytes, evidenceMime } from '../../contracts/reports-v1';
import type { createAccountAuth } from '../auth';
import type { Pool } from 'pg';
import { draftInput } from './draft';
import { ReportError, type ReportActor, type createReports } from './service';
import type { operationsAccess } from '../operations/access';

const uuid = z.uuid();
const version = z.number().int().min(1).max(2147483646);
const bodyParser = json({ limit: '24kb' });
const uploadParser = raw({ type: [...evidenceMime], limit: evidenceMaxBytes, inflate: false });

export function documentReportRoutes(document: OpenAPIObject) {
  const operations = [
    ['get', '/reference/report-categories', 'Get report categories and current agreement', 200],
    ['get', '/reports', 'List private reports', 200],
    ['post', '/reports', 'Create a private draft', 201],
    ['get', '/reports/{id}', 'Read a report and its evidence statuses', 200],
    ['patch', '/reports/{id}', 'Update an expected report version', 200],
    ['post', '/reports/{id}/submit', 'Submit a report for review', 200],
    ['post', '/reports/{id}/withdraw', 'Withdraw a report with a reason', 200],
    ['post', '/evidence/uploads', 'Create an evidence upload intent', 201],
    ['put', '/evidence/{id}/content', 'Upload to an active evidence intent', 200],
    ['post', '/evidence/{id}/complete', 'Queue evidence scanning', 200],
    ['get', '/evidence/{id}/status', 'Read the scan status', 200],
    ['get', '/evidence/{id}/access', 'Get a 60-second clean original link', 200],
    ['get', '/admin/evidence/{id}/preview', 'Get a 60-second staff image preview link', 200],
    ['post', '/admin/evidence/{id}/redactions', 'Queue permanent image redaction', 202],
    ['get', '/admin/evidence/{id}/redactions/{redactionId}', 'Read redaction status and link', 200],
  ] as const;
  for (const [method, route, summary, status] of operations) {
    const path = '/api/v1' + route;
    const parameters = [...route.matchAll(/\{([^}]+)\}/g)].map(([, name]) => ({
      name, in: 'path', required: true, schema: { type: 'string', format: 'uuid' },
    }));
    if (route.endsWith('/submit')) parameters.push({ name: 'Idempotency-Key', in: 'header', required: true,
      schema: { type: 'string', format: 'uuid' } });
    const authenticated = !route.startsWith('/reference/');
    document.paths[path] = { ...document.paths[path], [method]: {
      tags: ['Reports and evidence'], summary, parameters,
      responses: { [status]: { description: summary }, ...(authenticated ? {
        401: { description: 'Session required' }, 403: { description: 'Permission or verification required' },
      } : {}) },
    } };
  }
}

function input<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const errors = Object.fromEntries(parsed.error.issues.map(issue => [issue.path.join('.') || 'request', 'Periksa nilai yang diisi.']));
    throw new ReportError(422, 'INVALID_REQUEST', { fieldErrors: errors });
  }
  return parsed.data;
}

export function reportRoutes(origin: string, auth: ReturnType<typeof createAccountAuth>['auth'], vault: Pool, service: ReturnType<typeof createReports>,
  access?: ReturnType<typeof operationsAccess>) {
  const router = Router();
  router.get('/reference/report-categories', (_req, res) => { res.json({ categories, agreement }); });

  const authorize: RequestHandler = async (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
    if (req.method !== 'GET' && req.get('origin') !== origin) {
      res.status(403).json({ code: 'FORBIDDEN_ORIGIN' });
      return;
    }
    try {
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) throw new ReportError(401, 'AUTH_REQUIRED');
      if (session.session.recoveryRequired) throw new ReportError(403, 'MFA_RECOVERY_REQUIRED');
      const result = await vault.query<{ verified_since: Date | null; profile_id: string; alias: string }>(`
        SELECT u.public_id AS profile_id, u.name AS alias, CASE WHEN u.email_verified AND u.email_verified_at IS NOT NULL AND p.verified_at IS NOT NULL
          THEN GREATEST(u.email_verified_at, p.verified_at) END AS verified_since
        FROM identity_vault.users u LEFT JOIN identity_vault.verified_phones p ON p.user_id = u.id
        WHERE u.id = $1
      `, [session.user.id]);
      res.locals.actor = { id: session.user.id, profileId: result.rows[0]?.profile_id, alias: result.rows[0]?.alias, verifiedSince: result.rows[0]?.verified_since ?? null } satisfies ReportActor;
      next();
    } catch (error) { next(error); }
  };

  router.use(['/reports', '/evidence'], authorize);
  router.put('/evidence/:id/content', uploadParser, async (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw new ReportError(415, 'EVIDENCE_TYPE_INVALID');
    res.json(await service.upload(res.locals.actor, input(uuid, req.params.id), req.get('content-type') ?? '', req.body));
  });
  router.use(['/reports', '/evidence'], bodyParser);
  router.get('/reports', async (_req, res) => { res.json(await service.list(res.locals.actor)); });
  router.post('/reports', async (req, res) => { res.status(201).json(await service.create(res.locals.actor, input(draftInput, req.body))); });
  router.get('/reports/:id', async (req, res) => { res.json(await service.read(res.locals.actor, input(uuid, req.params.id))); });
  router.patch('/reports/:id', async (req, res) => {
    const { expectedVersion, fields } = input(z.object({ expectedVersion: version, fields: draftInput }).strict(), req.body);
    res.json(await service.edit(res.locals.actor, input(uuid, req.params.id), expectedVersion, fields));
  });
  router.post('/reports/:id/submit', async (req, res) => {
    const body = input(z.object({ expectedVersion: version, agreementVersion: z.string().max(40), response: z.string().trim().min(1).max(4000).optional(),
      turnstile: z.string().max(2048).optional() }).strict(), req.body);
    if (access) {
      await access.reserve('report-submit', res.locals.actor.id, 15);
      await access.verifyTurnstile('report_submit', body.turnstile);
    }
    res.json(await service.submit(res.locals.actor, input(uuid, req.params.id), body.expectedVersion, body.agreementVersion,
      input(uuid, req.get('Idempotency-Key')), body.response));
  });
  router.post('/reports/:id/withdraw', async (req, res) => {
    const { expectedVersion, reason } = input(z.object({ expectedVersion: version, reason: z.string().trim().min(1).max(1000) }).strict(), req.body);
    res.json(await service.withdraw(res.locals.actor, input(uuid, req.params.id), expectedVersion, reason));
  });
  router.post('/evidence/uploads', async (req, res) => {
    const { reportId, mime, size } = input(z.object({ reportId: uuid, mime: z.enum(evidenceMime), size: z.number().int().min(1).max(evidenceMaxBytes) }).strict(), req.body);
    res.status(201).json(await service.intent(res.locals.actor, reportId, mime, size));
  });
  router.post('/evidence/:id/complete', async (req, res) => { res.json(await service.complete(res.locals.actor, input(uuid, req.params.id), res.locals.requestId)); });
  router.get('/evidence/:id/status', async (req, res) => { res.json(await service.status(res.locals.actor, input(uuid, req.params.id))); });
  router.get('/evidence/:id/access', async (req, res) => { res.json(await service.access(res.locals.actor, input(uuid, req.params.id))); });

  const moderator: RequestHandler = async (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
    if (req.method !== 'GET' && req.get('origin') !== origin) throw new ReportError(403, 'FORBIDDEN_ORIGIN');
    const current = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!current) throw new ReportError(401, 'AUTH_REQUIRED');
    if (!current.user.twoFactorEnabled || current.session.recoveryRequired) throw new ReportError(403, 'MFA_REQUIRED');
    const role = await vault.query('SELECT 1 FROM identity_vault.staff_roles WHERE user_id=$1 AND role IN ($2,$3)',
      [current.user.id, 'MODERATOR', 'SUPER_ADMIN']);
    if (!role.rowCount) throw new ReportError(403, 'MODERATOR_REQUIRED');
    res.locals.moderator = current.user.id;
    next();
  };
  const coordinate = z.number().int().min(0).max(1600);
  const extent = coordinate.min(1);
  const rectangles = z.array(z.object({ left: coordinate, top: coordinate, width: extent, height: extent }).strict()).min(1).max(30);
  router.get('/admin/evidence/:id/preview', moderator, async (req, res) => {
    res.json(await service.preview(res.locals.moderator, input(uuid, req.params.id)));
  });
  router.post('/admin/evidence/:id/original', moderator, bodyParser, async (req, res) => {
    const { reason } = input(z.object({ reason: z.string().trim().min(1).max(1000) }).strict(), req.body);
    res.json(await service.staffOriginal(res.locals.moderator, input(uuid, req.params.id), res.locals.requestId, reason));
  });
  router.post('/admin/evidence/:id/redactions', moderator, bodyParser, async (req, res) => {
    const body = input(z.object({ rectangles }).strict(), req.body);
    res.status(202).json(await service.startRedaction(res.locals.moderator, input(uuid, req.params.id), body.rectangles, res.locals.requestId));
  });
  router.get('/admin/evidence/:id/redactions/:redactionId', moderator, async (req, res) => {
    res.json(await service.redaction(res.locals.moderator, input(uuid, req.params.id), input(uuid, req.params.redactionId)));
  });

  const onError: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error);
    const known = error instanceof ReportError;
    const status = known ? error.status : error.type === 'entity.too.large' ? 413 : error.type === 'entity.parse.failed' ? 400 : 503;
    const code = known ? error.code : status === 503 ? 'REPORTS_UNAVAILABLE' : 'INVALID_REQUEST';
    res.status(status).json({ code, message: code, requestId: res.locals.requestId, ...(known ? error.details : {}) });
  };
  router.use(['/reports', '/evidence', '/admin/evidence'], onError);
  return router;
}
