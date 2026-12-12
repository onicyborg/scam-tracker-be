import { Router, json } from 'express';
import { fromNodeHeaders } from 'better-auth/node';
import { z } from 'zod';
import { EmailChangeError, type createEmailChange } from './email-change';
import type { createAccountAuth } from './auth';
import { PhoneError, type createPhoneVerification } from './phone';

const challenge = z.object({ phone: z.string().max(32) }).strict();
const changeStart = z.object({ email: z.email().max(254), password: z.string().max(128) }).strict();
const changeConfirm = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
const verification = z.object({ challengeId: z.uuid(), otp: z.string().regex(/^\d{6}$/) }).strict();

export function accountRoutes(origin: string, auth: ReturnType<typeof createAccountAuth>['auth'],
  phone: ReturnType<typeof createPhoneVerification>,
  emailChange: ReturnType<typeof createEmailChange>,
  staffRole?: (id: string) => Promise<string | undefined>) {
  const router = Router();
  router.use(json({ limit: '8kb' }));
  router.all(/.*/, async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET' && req.get('origin') !== origin) {
      res.status(403).json({ code: 'FORBIDDEN_ORIGIN' });
      return;
    }
    if (req.method === 'POST' && req.path === '/email/confirm') {
      const input = changeConfirm.safeParse(req.body);
      try {
        if (!input.success) throw new EmailChangeError(422, 'EMAIL_LINK_INVALID');
        await emailChange.confirm(input.data.token);
        res.json({ changed: true });
      } catch (error) {
        const known = error instanceof EmailChangeError;
        res.status(known ? error.status : 503).json({ code: known ? error.code : 'ACCOUNT_UNAVAILABLE' });
      }
      return;
    }
    if (!['GET /', 'GET /sessions', 'POST /sessions/revoke', 'POST /phone/challenge', 'POST /phone/verify', 'POST /email/change'].includes(req.method + ' ' + req.path)) {
      next();
      return;
    }
    const current = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!current) {
      res.status(401).json({ code: 'AUTH_REQUIRED' });
      return;
    }
    if (current.session.recoveryRequired && (req.method !== 'GET' || req.path !== '/')) {
      res.status(403).json({ code: 'MFA_RECOVERY_REQUIRED' });
      return;
    }
    const userId = current.user.id;
    try {
      if (req.path === '/sessions') {
        const rows = await auth.api.listSessions({ headers: fromNodeHeaders(req.headers) });
        res.json(rows.map(row => ({ id: row.id, createdAt: row.createdAt, current: row.id === current.session.id })));
      } else if (req.path === '/sessions/revoke') {
        const id = z.uuid().safeParse(req.body?.id);
        if (!id.success || id.data === current.session.id) throw new PhoneError(422, 'INVALID_REQUEST');
        const headers = fromNodeHeaders(req.headers);
        const rows = await auth.api.listSessions({ headers });
        const target = rows.find(row => row.id === id.data);
        if (!target) throw new PhoneError(404, 'SESSION_NOT_FOUND');
        await auth.api.revokeSession({ headers, body: { token: target.token } });
        res.json({ revoked: true });
      } else if (req.method === 'GET') {
        const contact = await phone.status(userId);
        res.json({
          staffRole: !current.session.recoveryRequired && current.user.twoFactorEnabled ? await staffRole?.(userId) : undefined,
          alias: current.user.name, emailVerified: current.user.emailVerified,
          twoFactorEnabled: current.user.twoFactorEnabled,
          recoveryRequired: current.session.recoveryRequired, phone: contact,
          access: current.user.emailVerified ? contact.verified ? 'L2' : 'L1' : 'GUEST',
        });
      } else if (req.path === '/email/change') {
        const input = changeStart.safeParse(req.body);
        if (!input.success) throw new EmailChangeError(422, 'INVALID_REQUEST');
        await emailChange.start(userId, current.session.id, input.data.email, input.data.password);
        res.json({ sent: true });
      } else if (req.path === '/phone/challenge') {
        const body = challenge.safeParse(req.body);
        const event = z.uuid().safeParse(req.get('Idempotency-Key'));
        if (!body.success || !event.success) throw new PhoneError(422, 'INVALID_REQUEST');
        res.json(await phone.issue(userId, req.ip ?? 'unavailable', event.data, body.data.phone));
      } else {
        const body = verification.safeParse(req.body);
        if (!body.success) throw new PhoneError(422, 'INVALID_REQUEST');
        await phone.verify(userId, current.session.id, body.data.challengeId, body.data.otp);
        res.json({ phone: await phone.status(userId) });
      }
    } catch (error) {
      if (!(error instanceof PhoneError || error instanceof EmailChangeError)) {
        res.status(503).json({ code: 'ACCOUNT_UNAVAILABLE' });
        return;
      }
      if (error.status === 429) res.setHeader('Retry-After', 60);
      res.status(error.status).json({ code: error.code });
    }
  });
  router.use(((_error, _req, res, _next) => {
    void _next;
    res.status(400).json({ code: 'INVALID_REQUEST' });
  }) satisfies import('express').ErrorRequestHandler);
  return router;
}
