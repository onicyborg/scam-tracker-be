import { Router, json, raw, type Request, type RequestHandler, type Response } from 'express';
import type { Actor, Actors } from './core/actor';
import { AppError, errorHandler } from './core/errors';
import type { Limiter } from './core/rate-limit';
import type { createAccount } from './domain/account';
import type { createDiscovery } from './domain/discovery';
import { uploadLimit, uploadTypes, type createDiscussion } from './domain/discussion';
import type { createModeration } from './domain/moderation';
import { districts, reference } from './domain/reference';
import type { ReportService } from './domain/reports';
import type { createSitePreview } from './domain/site-preview';
import type { createSources } from './domain/sources';

export type Services = {
  actors: Actors;
  limit: Limiter;
  reports: ReportService;
  discovery: ReturnType<typeof createDiscovery>;
  discussion: ReturnType<typeof createDiscussion>;
  moderation: ReturnType<typeof createModeration>;
  account: ReturnType<typeof createAccount>;
  sites: ReturnType<typeof createSitePreview>;
  sources: ReturnType<typeof createSources>;
};

const actorOf = (res: Response) => res.locals.actor as Actor | null;
const send = (res: Response, file: { bytes: Buffer; mime: string; name: string }, inline: boolean, noStore = true) => {
  if (noStore) res.set('Cache-Control', 'private, no-store');
  res.set({
    'Content-Type': file.mime, 'Content-Length': String(file.bytes.length),
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    'Content-Disposition': (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(file.name),
  }).end(file.bytes);
};

export function apiRoutes(origin: string, services: Services, log: { error(data: object, message: string): void }) {
  const { actors, reports, discovery, discussion, moderation, account, sites, sources } = services;
  const router = Router();

  router.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('origin') !== origin) throw new AppError(403, 'FORBIDDEN_ORIGIN');
    next();
  });
  const withActor: RequestHandler = async (req, res, next) => {
    res.locals.actor = await actors.identify(req.headers);
    next();
  };

  // Public reference data and checker.
  router.get('/reference', (_req, res) => { res.set('Cache-Control', 'public, max-age=300').json(reference()); });
  router.get('/reference/districts', (_req, res) => { res.set('Cache-Control', 'public, max-age=3600').json(districts); });
  router.post('/checks', json({ limit: '4kb' }), async (req, res) => {
    await services.limit('check', req.ip ?? 'unknown', 60, 60);
    res.json(await discovery.check(req.body));
  });
  router.get('/stats', async (_req, res) => { res.set('Cache-Control', 'public, max-age=60').json(await discovery.stats()); });
  router.get('/map', async (req, res) => { res.json(await discovery.map(req.query.period)); });
  router.get('/map/:code/reports', async (req, res) => { res.json(await discovery.districtReports(String(req.params.code), req.query.period)); });
  router.get('/profiles/:publicId', async (req, res) => { res.json(await discovery.profile(String(req.params.publicId))); });

  // Uploads take raw bytes so files never pass through a multipart parser.
  router.post('/uploads', withActor, raw({ type: uploadTypes, limit: uploadLimit, inflate: false }), async (req, res) => {
    res.status(201).json(await discussion.upload(actorOf(res), req.query.purpose, req.get('x-file-name') && decodeURIComponent(req.get('x-file-name')!),
      (req.get('content-type') ?? '').split(';')[0].trim(), req.body));
  });

  router.use(json({ limit: '64kb' }), withActor);

  router.get('/me', async (req, res) => { res.json(await account.me(req.headers, actorOf(res))); });
  router.put('/me/profile', async (_req, res) => { res.json(await account.saveProfile(actorOf(res), _req.body)); });
  router.patch('/me/persona', async (req, res) => { res.json(await account.updatePersona(actorOf(res), req.body)); });
  router.get('/me/reports', async (req, res) => {
    const actor = actorOf(res);
    if (!actor) throw new AppError(401, 'AUTH_REQUIRED');
    res.json(await reports.mine(actor, req.query));
  });

  router.get('/reports', async (req, res) => {
    res.json(await reports.list({ cursor: req.query.cursor as string | undefined, q: req.query.q as string | undefined,
      category: req.query.category as string | undefined, page: req.query.page, pageSize: req.query.pageSize }));
  });
  router.post('/reports', async (req, res) => { res.status(201).json(await reports.create(actorOf(res), req.body, req.get('idempotency-key'))); });
  router.get('/reports/:code', async (req, res) => { res.json(await reports.detail(String(req.params.code), actorOf(res))); });
  router.post('/reports/:code/withdraw', async (req, res) => { res.json(await reports.withdraw(actorOf(res), String(req.params.code), req.body)); });
  router.post('/reports/:code/intel', async (req, res) => { res.status(201).json(await reports.propose(actorOf(res), String(req.params.code), req.body)); });
  router.post('/intel/:id/decision', async (req, res) => { res.json(await reports.decide(actorOf(res), String(req.params.id), req.body)); });
  router.get('/intel/:id/preview', async (req, res) => { res.json(await sites.preview(actorOf(res), String(req.params.id), req.ip ?? 'unknown')); });
  router.delete('/intel/:id', async (req, res) => { res.json(await reports.retract(actorOf(res), String(req.params.id))); });

  router.get('/reports/:code/messages', async (req, res) => {
    res.json(await discussion.list(String(req.params.code), actorOf(res), { before: req.query.before as string | undefined, after: req.query.after as string | undefined }));
  });
  router.post('/reports/:code/messages', async (req, res) => { res.status(201).json(await discussion.send(actorOf(res), String(req.params.code), req.body)); });
  router.get('/messages/:id', async (req, res) => { res.json(await discussion.message(String(req.params.id), actorOf(res))); });
  router.get('/uploads/:id', async (req, res) => { res.json(await discussion.uploadStatus(actorOf(res), String(req.params.id))); });
  router.get('/files/:id', async (req: Request, res) => {
    const file = await discussion.file(actorOf(res), String(req.params.id));
    const image = file.mime.startsWith('image/');
    const video = file.mime.startsWith('video/');
    const thumb = image && req.query.thumb === '1';
    // Clean files never change, so the browser may keep them briefly; the permission check above still runs on every request.
    const etag = `"${file.sha256 ?? file.id}${thumb ? '-t' : ''}"`;
    res.set({ ETag: etag, 'Cache-Control': 'private, max-age=600', 'Accept-Ranges': video ? 'bytes' : 'none' });
    if (req.get('if-none-match') === etag) { res.status(304).end(); return; }
    const inline = (image || video) && req.query.download !== '1';
    const range = video ? /^bytes=(\d*)-(\d*)$/.exec(req.get('range') ?? '') : null;
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, file.size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), file.size - 1) : range[1] ? Math.min(start + 2 * 1024 * 1024 - 1, file.size - 1) : file.size - 1;
      if (start >= file.size || end < start) { res.status(416).set('Content-Range', `bytes */${file.size}`).end(); return; }
      const bytes = await file.range(start, end);
      res.status(206).set('Content-Range', `bytes ${start}-${start + bytes.length - 1}/${file.size}`);
      send(res, { bytes, mime: file.mime, name: file.name }, inline, false);
      return;
    }
    const bytes = await file.read(thumb);
    send(res, { bytes, mime: file.mime, name: file.name }, inline, false);
  });

  router.post('/reports/:code/exports', async (req, res) => { res.status(202).json(await moderation.requestExport(actorOf(res), String(req.params.code))); });
  router.get('/exports/:id', async (req, res) => { res.json(await moderation.exportStatus(actorOf(res), String(req.params.id))); });
  router.get('/exports/:id/file', async (req, res) => {
    const file = await moderation.exportFile(actorOf(res), String(req.params.id));
    send(res, { ...file, mime: 'application/pdf' }, false);
  });

  router.post('/flags', async (req, res) => { res.status(201).json(await moderation.flag(actorOf(res), req.body)); });
  router.get('/notifications', async (req, res) => { res.json(await moderation.notifications(actorOf(res), req.query)); });
  router.post('/notifications/read', async (req, res) => { res.json(await moderation.markRead(actorOf(res), req.body)); });

  router.post('/public-sources/:id/corrections', async (req, res) => {
    res.status(201).json(await sources.requestCorrection(actorOf(res), String(req.params.id), req.body));
  });
  router.get('/admin/public-sources', async (req, res) => { res.json(await sources.list(actorOf(res), req.query)); });
  router.post('/admin/public-sources', async (req, res) => { res.status(201).json(await sources.create(actorOf(res), req.body)); });
  router.get('/admin/public-sources/corrections', async (req, res) => { res.json(await sources.corrections(actorOf(res), req.query)); });
  router.post('/admin/public-sources/corrections/:id/resolve', async (req, res) => {
    res.json(await sources.resolveCorrection(actorOf(res), String(req.params.id), req.body));
  });
  router.get('/admin/public-sources/:id', async (req, res) => { res.json(await sources.detail(actorOf(res), String(req.params.id))); });
  router.post('/admin/public-sources/:id/visibility', async (req, res) => {
    res.json(await sources.setHidden(actorOf(res), String(req.params.id), req.body));
  });

  router.get('/admin/summary', async (_req, res) => { res.json(await moderation.summary(actorOf(res))); });
  router.get('/admin/flags', async (req, res) => { res.json(await moderation.queue(actorOf(res), req.query)); });
  router.post('/admin/flags/:id/resolve', async (req, res) => { res.json(await moderation.resolve(actorOf(res), String(req.params.id), req.body)); });
  router.post('/admin/moderate', async (req, res) => { res.json(await moderation.moderate(actorOf(res), req.body)); });
  router.get('/admin/users', async (req, res) => { res.json(await account.directory(actorOf(res), req.query)); });
  router.get('/admin/identity/unlock', async (_req, res) => { res.json(await account.identityUnlock(actorOf(res))); });
  router.post('/admin/identity/unlock', async (req, res) => { res.json(await account.unlockIdentity(actorOf(res), req.headers, req.body)); });
  router.delete('/admin/identity/unlock', async (_req, res) => { res.json(await account.lockIdentity(actorOf(res))); });
  router.post('/admin/users/:publicId/suspension', async (req, res) => { res.json(await moderation.suspend(actorOf(res), String(req.params.publicId), req.body)); });
  router.get('/admin/staff', async (_req, res) => { res.json(await account.staff(actorOf(res))); });
  router.put('/admin/staff/:publicId', async (req, res) => {
    res.json(await account.setStaffRole(actorOf(res), req.headers, String(req.params.publicId), req.body));
  });
  router.post('/admin/identity/:publicId/access', async (req, res) => {
    res.json(await account.identity(actorOf(res), req.headers, String(req.params.publicId), req.body));
  });

  router.use(errorHandler(log));
  return router;
}

export const documentedRoutes = [
  ['get', '/reference', 'Provider, category and information-kind catalog'], ['get', '/reference/districts', 'Districts'],
  ['post', '/checks', 'Exact lookup across report targets and canvas information'], ['get', '/stats', 'Public counters'],
  ['get', '/map', 'District aggregates derived from location information'], ['get', '/map/{code}/reports', 'Reports in a district'],
  ['get', '/profiles/{publicId}', 'Public persona'], ['post', '/uploads', 'Upload raw bytes for scanning'],
  ['get', '/uploads/{id}', 'Scan status'], ['get', '/files/{id}', 'Stream a permitted file'],
  ['get', '/me', 'Own account'], ['put', '/me/profile', 'Save private identity data'], ['patch', '/me/persona', 'Update public persona'],
  ['get', '/me/reports', 'Own reports'], ['get', '/reports', 'Browse published reports'], ['post', '/reports', 'Publish a report'],
  ['get', '/reports/{code}', 'Report with information tree'], ['post', '/reports/{code}/withdraw', 'Withdraw own report'],
  ['post', '/reports/{code}/intel', 'Add or propose information'], ['post', '/intel/{id}/decision', 'Approve or reject a proposal'],
  ['get', '/intel/{id}/preview', 'Preview of a reported website'], ['delete', '/intel/{id}', 'Retract own proposal'], ['get', '/reports/{code}/messages', 'Discussion history'],
  ['post', '/reports/{code}/messages', 'Post a message'], ['get', '/messages/{id}', 'Read one message'],
  ['post', '/reports/{code}/exports', 'Request a PDF export'], ['get', '/exports/{id}', 'Export status'], ['get', '/exports/{id}/file', 'Download export'],
  ['post', '/flags', 'Flag content or dispute'], ['get', '/notifications', 'Notifications'], ['post', '/notifications/read', 'Mark read'],
  ['get', '/admin/summary', 'Moderation overview'], ['get', '/admin/flags', 'Flag queue'], ['post', '/admin/flags/{id}/resolve', 'Resolve flag'],
  ['post', '/admin/moderate', 'Hide or restore content'], ['get', '/admin/users', 'Browse users with filters'],
  ['post', '/admin/users/{publicId}/suspension', 'Suspend or lift'], ['post', '/admin/identity/{publicId}/access', 'Open private identity (Super Admin)'],
  ['get', '/admin/identity/unlock', 'Identity unlock status (Super Admin)'], ['post', '/admin/identity/unlock', 'Show real identity data for 30 minutes (Super Admin)'],
  ['delete', '/admin/identity/unlock', 'Hide real identity data again (Super Admin)'],
  ['post', '/public-sources/{id}/corrections', 'Ask for a correction of a public-source case'],
  ['get', '/admin/public-sources', 'List public-source cases (Super Admin)'], ['post', '/admin/public-sources', 'Add a public-source case (Super Admin)'],
  ['get', '/admin/public-sources/corrections', 'Correction requests (Super Admin)'],
  ['post', '/admin/public-sources/corrections/{id}/resolve', 'Decide a correction request (Super Admin)'],
  ['get', '/admin/public-sources/{id}', 'Public-source case with source and evidence (Super Admin)'],
  ['post', '/admin/public-sources/{id}/visibility', 'Hide or restore a public-source case (Super Admin)'],
  ['get', '/admin/staff', 'List staff (Super Admin)'], ['put', '/admin/staff/{publicId}', 'Grant, change or remove a staff role (Super Admin)'],
] as const;
