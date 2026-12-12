import { Router, json, raw, type ErrorRequestHandler, type RequestHandler } from 'express';
import type { OpenAPIObject } from '@nestjs/swagger';
import { fromNodeHeaders } from 'better-auth/node';
import type { IncomingMessage } from 'node:http';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { createAccountAuth } from '../auth';
import { ReportError } from '../reports/service';
import { attachmentLimit, attachmentTypes } from './attachment';
import { attachmentNodeInput, addEventInput, canvasInput, createCaseInput, deleteEventInput, editEventInput, identifier, inviteInput, version } from './input';
import type { CaseActor, createCases } from './service';

type Auth = ReturnType<typeof createAccountAuth>['auth'];
type Updates = { publish(caseId: string): Promise<void>; revoke(caseId: string, userId: string): Promise<void> };

export function caseIdentity(vault: Pool, auth: Auth) {
  async function find(column: 'id' | 'name', value: string) {
    const { rows } = await vault.query<CaseActor>(`
      SELECT u.id, u.public_id AS "profileId", u.name AS alias,
        (u.email_verified_at IS NOT NULL AND p.verified_at IS NOT NULL) AS verified
      FROM identity_vault.users u
      LEFT JOIN identity_vault.verified_phones p ON p.user_id = u.id
      WHERE u.${column} = $1 AND u.email_verified
    `, [value]);
    return rows[0];
  }
  return {
    async identify(headers: IncomingMessage['headers']) {
      const session = await auth.api.getSession({ headers: fromNodeHeaders(headers), query: { disableCookieCache: true, disableRefresh: true } });
      if (!session || session.session.recoveryRequired) return null;
      return await find('id', session.user.id) ?? null;
    },
    byAlias: (alias: string) => find('name', alias),
  };
}
type Identity = ReturnType<typeof caseIdentity>;

function input<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ReportError(422, 'INVALID_REQUEST', {
    fieldErrors: Object.fromEntries(parsed.error.issues.map(issue => [issue.path.join('.') || 'request', 'Periksa nilai yang diisi.'])),
  });
  return parsed.data;
}
const queryVersion = z.string().regex(/^[0-9]{1,10}$/).transform(Number).pipe(version).optional();

export function caseRoutes(origin: string, identity: Identity, service: ReturnType<typeof createCases>, updates: Updates,
  limit?: (scope: string, id: string, max: number) => Promise<void>) {
  const router = Router();
  const authorize: RequestHandler = async (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
    if (req.method !== 'GET' && req.get('origin') !== origin) throw new ReportError(403, 'FORBIDDEN_ORIGIN');
    const actor = await identity.identify(req.headers);
    if (!actor) throw new ReportError(401, 'AUTH_REQUIRED');
    res.locals.actor = actor;
    next();
  };
  router.get('/cases/public', async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await service.publicList(input(identifier.optional(), req.query.before)));
  });
  router.get('/cases/public/:id', async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await service.publicRoom(input(identifier, req.params.id), (await identity.identify(req.headers))?.id));
  });
  router.use('/cases', authorize, json({ limit: '32kb' }));
  router.get('/cases', async (req, res) => {
    res.json(await service.list(res.locals.actor, input(identifier.optional(), req.query.before)));
  });
  router.post('/cases', async (req, res) => {
    const actor: CaseActor = res.locals.actor;
    await limit?.('case-create', actor.id, 10);
    res.status(201).json(await service.create(actor, input(createCaseInput, req.body)));
  });
  router.get('/cases/:id', async (req, res) => {
    res.json(await service.detail(res.locals.actor.id, input(identifier, req.params.id)));
  });
  router.post('/cases/:id/members', async (req, res) => {
    const { alias, role } = input(inviteInput, req.body);
    const actorId: string = res.locals.actor.id;
    await limit?.('case-invite', actorId, 30);
    res.json(await service.invite(actorId, input(identifier, req.params.id), role, () => identity.byAlias(alias), res.locals.requestId));
  });
  router.post('/cases/:id/requests', async (req, res) => {
    await limit?.('case-request', res.locals.actor.id, 30);
    res.json(await service.requestJoin(res.locals.actor, input(identifier, req.params.id)));
  });
  router.post('/cases/:id/requests/:memberId', async (req, res) => {
    const { approve } = input(z.object({ approve: z.boolean() }).strict(), req.body);
    res.json(await service.decideJoin(res.locals.actor.id, input(identifier, req.params.id), input(identifier, req.params.memberId), approve, res.locals.requestId));
  });
  router.post('/cases/:id/invitation', async (req, res) => {
    res.json(await service.accept(res.locals.actor.id, input(identifier, req.params.id), res.locals.requestId));
  });
  router.delete('/cases/:id/members/:memberId', async (req, res) => {
    const caseId = input(identifier, req.params.id);
    const userId = await service.revoke(res.locals.actor.id, caseId, input(identifier, req.params.memberId), res.locals.requestId);
    res.json({ revoked: true });
    void updates.revoke(caseId, userId).catch(() => undefined);
  });
  router.get('/cases/:id/canvas', async (req, res) => {
    res.json(await service.read(res.locals.actor.id, input(identifier, req.params.id), input(queryVersion, req.query.version)));
  });
  router.get('/cases/:id/document', async (req, res) => {
    res.json(await service.document(res.locals.actor.id, input(identifier, req.params.id)));
  });
  router.post('/cases/:id/document', async (req, res) => {
    const body = input(z.object({ version: z.number().int().min(0), canvasVersion: version, summary: z.string().trim().min(1).max(3000),
      items: z.array(identifier).max(650) }).strict(), req.body);
    res.json(await service.publishDocument(res.locals.actor.id, input(identifier, req.params.id), body));
  });
  router.get('/cases/:id/history', async (req, res) => {
    res.json(await service.history(res.locals.actor.id, input(identifier, req.params.id), input(queryVersion, req.query.before)));
  });
  router.get('/cases/:id/events', async (req, res) => {
    const { events, version, currentVersion } = await service.read(res.locals.actor.id, input(identifier, req.params.id),
      input(queryVersion, req.query.version));
    res.json({ events, version, currentVersion });
  });
  router.post('/cases/:id/canvas/attachment', raw({ type: attachmentTypes, limit: attachmentLimit, inflate: false }), async (req, res) => {
    const caseId = input(identifier, req.params.id);
    await limit?.('case-attachment', res.locals.actor.id, 20);
    let metadata: unknown;
    try { metadata = JSON.parse(decodeURIComponent(req.get('x-node-metadata') ?? '')); }
    catch { throw new ReportError(422, 'CASE_ATTACHMENT_INVALID'); }
    if (!Buffer.isBuffer(req.body)) throw new ReportError(422, 'CASE_ATTACHMENT_INVALID');
    res.json(await service.saveAttachmentNode(res.locals.actor.id, caseId, input(attachmentNodeInput, metadata),
      req.get('content-type')?.split(';')[0] ?? '', req.body));
    void updates.publish(caseId).catch(() => undefined);
  });
  router.get('/cases/:id/canvas/attachment/:attachmentId', async (req, res) => {
    const url = await service.attachmentUrl(res.locals.actor.id, input(identifier, req.params.id),
      input(identifier, req.params.attachmentId), input(queryVersion, req.query.version));
    res.redirect(302, url);
  });
  router.patch('/cases/:id/canvas', async (req, res) => {
    const caseId = input(identifier, req.params.id);
    res.json(await service.editCanvas(res.locals.actor.id, caseId, input(canvasInput, req.body)));
    void updates.publish(caseId).catch(() => undefined);
  });
  router.post('/cases/:id/events', async (req, res) => {
    const caseId = input(identifier, req.params.id);
    res.status(201).json(await service.addEvent(res.locals.actor.id, caseId, input(addEventInput, req.body)));
    void updates.publish(caseId).catch(() => undefined);
  });
  router.patch('/cases/:id/events/:eventId', async (req, res) => {
    const caseId = input(identifier, req.params.id);
    res.json(await service.editEvent(res.locals.actor.id, caseId, input(identifier, req.params.eventId), input(editEventInput, req.body)));
    void updates.publish(caseId).catch(() => undefined);
  });
  router.delete('/cases/:id/events/:eventId', async (req, res) => {
    const caseId = input(identifier, req.params.id);
    res.json(await service.deleteEvent(res.locals.actor.id, caseId, input(identifier, req.params.eventId),
      input(deleteEventInput, req.body).expectedVersion));
    void updates.publish(caseId).catch(() => undefined);
  });

  const errors: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) { next(error); return; }
    if (error instanceof ReportError) { res.status(error.status).json({ code: error.code, ...error.details }); return; }
    if (error?.status === 413 || error?.status === 400) {
      res.status(error.status).json({ code: 'INVALID_REQUEST' });
      return;
    }
    res.status(503).json({ code: 'CASE_UNAVAILABLE' });
  };
  router.use('/cases', errors);
  return router;
}

export function documentCases(document: OpenAPIObject) {
  const routes = [
    ['get', '/public', 'Browse published cases', 200], ['get', '/public/{id}', 'Read the public case projection', 200],
    ['get', '', 'List cases and invitations', 200], ['post', '', 'Create a private case', 201],
    ['get', '/{id}', 'Read the case and its membership', 200], ['post', '/{id}/members', 'Invite a member or change their role', 200],
    ['post','/{id}/requests','Request membership in a published case',200], ['post','/{id}/requests/{memberId}','Decide a membership request',200],
    ['post', '/{id}/invitation', 'Accept an invitation', 200], ['delete', '/{id}/members/{memberId}', 'Revoke membership or an invitation', 200],
    ['post', '/{id}/canvas/attachment', 'Upload a private attachment and save its canvas node', 200],
    ['get', '/{id}/canvas/attachment/{attachmentId}', 'Open a private canvas attachment', 302],
    ['get', '/{id}/canvas', 'Read a versioned snapshot', 200], ['patch', '/{id}/canvas', 'Apply proposal operations atomically', 200],
    ['get','/{id}/document','Read the official case report',200], ['post','/{id}/document','Set a reviewed report version',200],
    ['get', '/{id}/history', 'Read snapshot history', 200], ['get', '/{id}/events', 'Read sourced timeline events', 200],
    ['post', '/{id}/events', 'Add a sourced event', 201], ['patch', '/{id}/events/{eventId}', 'Revise a timeline event', 200],
    ['delete', '/{id}/events/{eventId}', 'Remove an event in a new snapshot', 200],
  ] as const;
  for (const [method, route, summary, status] of routes) {
    const path = '/api/v1/cases' + route;
    const parameters = [...route.matchAll(/\{([^}]+)\}/g)].map(([, name]) => ({
      in: 'path', name, required: true, schema: { type: 'string', format: 'uuid' },
    }));
    document.paths[path] = { ...document.paths[path], [method]: {
      tags: ['Private investigation cases'], summary, parameters,
      responses: { [status]: { description: summary }, 401: { description: 'Session required' }, 403: { description: 'Permission required' },
        404: { description: 'Case or resource unavailable' }, 409: { description: 'VERSION_CONFLICT with currentVersion' },
        422: { description: 'Invalid request or graph operation' } },
    } };
  }
}
